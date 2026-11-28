using System.Threading.Channels;
using Microsoft.Data.Sqlite;

namespace WPods.Core;

internal readonly record struct HeartRateHistoryPoint(long TimestampMs, int Bpm);

internal sealed record HeartRateHistoryResult(long Count, int? Min, int? Max, double? Average,
    IReadOnlyList<HeartRateHistoryPoint> Points, IReadOnlyList<HeartRateHistoryPoint> Rows);

internal sealed class HeartRateHistoryStore : IAsyncDisposable
{
    private const int PageSize = 100;
    private const int ChartBuckets = 240;
    private const string Selection = "FROM readings WHERE device = $device AND timestamp_ms BETWEEN $start AND $end";
    private readonly string _file;
    private readonly Channel<Work> _queue = Channel.CreateUnbounded<Work>(new UnboundedChannelOptions { SingleReader = true });
    private readonly Task _worker;

    // Serialize reads with incoming samples so a query sees every previously queued write.
    // Microsoft.Data.Sqlite performs synchronous I/O even for its async methods.
    // https://learn.microsoft.com/dotnet/standard/data/sqlite/async
    private sealed record Work(Action<SqliteConnection> Run, Action<Exception> OnFailure);

    internal HeartRateHistoryStore()
        : this(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "WPods"))
    {
    }

    internal HeartRateHistoryStore(string directory)
    {
        _file = Path.Combine(directory, "heart-rate.db");
        _worker = Task.Run(ProcessAsync);
    }

    internal event Action<ulong>? ReadingSaved;

    internal void Record(ulong address, long timestampMs, byte bpm)
    {
        var work = new Work(db =>
        {
            using var command = db.CreateCommand();
            command.CommandText = "INSERT INTO readings(device, timestamp_ms, bpm) VALUES ($device, $time, $bpm)";
            command.Parameters.AddWithValue("$device", checked((long)address));
            command.Parameters.AddWithValue("$time", timestampMs);
            command.Parameters.AddWithValue("$bpm", (int)bpm);
            command.ExecuteNonQuery();
            if (timestampMs <= _cachedThrough)
            {
                _buckets.Clear();
                _cachedThrough = long.MinValue;
            }
            ReadingSaved?.Invoke(address);
        }, ex => Log.Error("heart-rate", "Could not save a reading", ex));
        if (!_queue.Writer.TryWrite(work))
        {
            Log.Warn("heart-rate", "Reading arrived after history shutdown");
        }
    }

    internal Task<HeartRateHistoryResult> QueryAsync(ulong address, string range, long endMs, int page,
        long? chartSpanMs = null, long? chartEndMs = null, long? recordsEndMs = null)
    {
        long duration = range switch
        {
            "hour" => 3_600_000L,
            "day" => 86_400_000L,
            "week" => 7 * 86_400_000L,
            "month" => 30 * 86_400_000L,
            _ => throw new ArgumentOutOfRangeException(nameof(range)),
        };
        ArgumentOutOfRangeException.ThrowIfNegative(page);
        long start = checked(endMs - duration);
        long span = Math.Clamp(chartSpanMs ?? duration, 60_000L, duration);
        long chartEnd = Math.Clamp(chartEndMs ?? endMs, start + span, endMs);
        long recordsEnd = page == 0 ? endMs : Math.Min(recordsEndMs ?? endMs, endMs);
        ArgumentOutOfRangeException.ThrowIfNegative(recordsEnd);
        var result = new TaskCompletionSource<HeartRateHistoryResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!_queue.Writer.TryWrite(new Work(
            db => result.SetResult(Query(db, address, start, endMs, page, chartEnd - span, chartEnd, recordsEnd)),
            ex => result.SetException(ex))))
        {
            result.SetException(new ObjectDisposedException(nameof(HeartRateHistoryStore)));
        }
        return result.Task;
    }

    public async ValueTask DisposeAsync()
    {
        _queue.Writer.TryComplete();
        await _worker.ConfigureAwait(false);
    }

    private async Task ProcessAsync()
    {
        SqliteConnection? connection = null;
        try
        {
            await foreach (Work work in _queue.Reader.ReadAllAsync().ConfigureAwait(false))
            {
                for (int attempt = 0; ; attempt++)
                {
                    try
                    {
                        connection ??= Open();
                        work.Run(connection);
                        break;
                    }
                    catch (Exception ex)
                    {
                        connection?.Dispose();
                        connection = null;
                        // SQLite transaction errors leave the statement unapplied. Reopen once for
                        // transient I/O, capacity or sharing problems before reporting a failed write.
                        if (attempt == 0 && (ex is IOException || ex is SqliteException { SqliteErrorCode: 5 or 6 or 10 or 13 or 14 }))
                        {
                            await Task.Delay(250).ConfigureAwait(false);
                            continue;
                        }
                        work.OnFailure(ex);
                        break;
                    }
                }
            }
        }
        finally
        {
            connection?.Dispose();
        }
    }

    private SqliteConnection Open()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(_file)!);
        var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = _file, Pooling = false }.ToString());
        try
        {
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = """
                PRAGMA journal_mode = WAL;
                CREATE TABLE IF NOT EXISTS readings(
                    id INTEGER PRIMARY KEY, device INTEGER NOT NULL,
                    timestamp_ms INTEGER NOT NULL, bpm INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS readings_device_time ON readings(device, timestamp_ms);
                """;
            command.ExecuteNonQuery();
            return db;
        }
        catch
        {
            db.Dispose();
            throw;
        }
    }

    private readonly record struct Bucket(long Count, long Sum, HeartRateHistoryPoint Low, HeartRateHistoryPoint High);
    private readonly Dictionary<(ulong Address, long Start, long Width), Bucket> _buckets = [];
    private long _cachedThrough = long.MinValue;

    // A rolling month can contain millions of readings. Reuse complete, clock-aligned buckets
    // between live updates; always reread the partial buckets at the two moving edges.
    private (long Count, long Sum, int? Min, int? Max) Summarize(SqliteCommand command, ulong address,
        long start, long end, List<HeartRateHistoryPoint>? points)
    {
        long width = (end - start) / (ChartBuckets - 1) + 1;
        long count = 0, sum = 0;
        int? min = null, max = null;
        for (long left = start; left <= end;)
        {
            long offset = ((left % width) + width) % width;
            long right = left + Math.Min(end - left, width - offset - 1);
            var key = (address, left, width);
            if (!_buckets.TryGetValue(key, out Bucket bucket) || right - left + 1 != width)
            {
                SetInterval(command, left, right);
                // Each SELECT has a single MIN or MAX. SQLite returns timestamp_ms from the
                // row containing that extremum, so the tooltip always describes an actual sample.
                command.CommandText = $"SELECT COUNT(*), SUM(bpm), MIN(bpm), timestamp_ms {Selection} " +
                    $"UNION ALL SELECT 0, 0, MAX(bpm), timestamp_ms {Selection}";
                using var reader = command.ExecuteReader();
                reader.Read();
                long size = reader.GetInt64(0);
                bucket = default;
                if (size > 0)
                {
                    var low = new HeartRateHistoryPoint(reader.GetInt64(3), reader.GetInt32(2));
                    long total = reader.GetInt64(1);
                    reader.Read();
                    bucket = new Bucket(size, total, low, new(reader.GetInt64(3), reader.GetInt32(2)));
                }
                if (offset == 0 && right - left + 1 == width)
                {
                    if (_buckets.Count >= 4096)
                    {
                        _buckets.Clear();
                    }
                    _buckets[key] = bucket;
                    _cachedThrough = Math.Max(_cachedThrough, right);
                }
            }
            if (bucket.Count > 0)
            {
                count += bucket.Count;
                sum += bucket.Sum;
                min = Math.Min(min ?? bucket.Low.Bpm, bucket.Low.Bpm);
                max = Math.Max(max ?? bucket.High.Bpm, bucket.High.Bpm);
                points?.Add(bucket.Low);
                points?.Add(bucket.High);
            }
            if (right == end)
            {
                break;
            }
            left = right + 1;
        }
        return (count, sum, min, max);
    }

    private static void SetInterval(SqliteCommand command, long start, long end)
    {
        command.Parameters["$start"].Value = start;
        command.Parameters["$end"].Value = end;
    }

    private HeartRateHistoryResult Query(SqliteConnection db, ulong address, long start, long end, int page,
        long chartStart, long chartEnd, long recordsEnd)
    {
        using var tx = db.BeginTransaction(deferred: true);
        using var command = db.CreateCommand();
        command.Transaction = tx;
        command.Parameters.AddWithValue("$device", checked((long)address));
        command.Parameters.AddWithValue("$start", start);
        command.Parameters.AddWithValue("$end", end);
        bool fullChart = start == chartStart && end == chartEnd;
        var extrema = new List<HeartRateHistoryPoint>();
        var summary = Summarize(command, address, start, end, fullChart ? extrema : null);
        long chartCount = fullChart ? summary.Count : Summarize(command, address, chartStart, chartEnd, extrema).Count;
        SetInterval(command, chartStart, chartEnd);
        List<HeartRateHistoryPoint> points;
        if (chartCount <= ChartBuckets * 2)
        {
            command.CommandText = "SELECT timestamp_ms, bpm " + Selection + " ORDER BY timestamp_ms, id";
            points = ReadPoints(command);
        }
        else
        {
            command.CommandText = "SELECT timestamp_ms, bpm " + Selection + " ORDER BY timestamp_ms, id LIMIT 1";
            extrema.AddRange(ReadPoints(command));
            command.CommandText = "SELECT timestamp_ms, bpm " + Selection + " ORDER BY timestamp_ms DESC, id DESC LIMIT 1";
            extrema.AddRange(ReadPoints(command));
            points = extrema.Distinct().OrderBy(p => p.TimestampMs).ToList();
        }
        SetInterval(command, recordsEnd - (end - start), recordsEnd);
        command.CommandText = "SELECT timestamp_ms, bpm " + Selection + " ORDER BY timestamp_ms DESC, id DESC LIMIT $limit OFFSET $offset";
        command.Parameters.AddWithValue("$limit", PageSize);
        command.Parameters.AddWithValue("$offset", (long)page * PageSize);
        var rows = ReadPoints(command);
        tx.Commit();
        return new(summary.Count, summary.Min, summary.Max, summary.Count == 0 ? null : (double)summary.Sum / summary.Count, points, rows);
    }

    private static List<HeartRateHistoryPoint> ReadPoints(SqliteCommand command)
    {
        var points = new List<HeartRateHistoryPoint>();
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            points.Add(new HeartRateHistoryPoint(reader.GetInt64(0), reader.GetInt32(1)));
        }
        return points;
    }
}
