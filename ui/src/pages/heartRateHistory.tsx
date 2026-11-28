import { createSegmented } from '../components/segmented';
import { setHidden } from '../dom';
import { post } from '../host';
import { t } from '../i18n';
import { Icon } from '../icons';
import type { HeartRatePoint, HistoryRange } from '../protocol';
import { current, store } from '../state';
import type { Page } from './page';

const HOUR = 3_600_000;
const durations: Record<HistoryRange, number> = {
  hour: HOUR,
  day: 24 * HOUR,
  week: 168 * HOUR,
  month: 720 * HOUR,
};
const PAGE_SIZE = 100;

function makePanel(
  name: 'chart' | 'records',
  content: HTMLElement,
): HTMLElement {
  content.id = 'history-' + name;
  const title = (
    <button
      type="button"
      class="wp-hist__toggle"
      aria-expanded="true"
      aria-controls={content.id}
    >
      <span l:text={name === 'chart' ? 'history.chart' : 'history.records'} />
      <Icon name="chevron-down" />
    </button>
  ) as HTMLButtonElement;
  const panel = (
    <section class="wp-hist__panel">
      {title}
      {content}
    </section>
  ) as HTMLElement;
  title.onclick = () => {
    content.hidden = !content.hidden;
    title.setAttribute('aria-expanded', String(!content.hidden));
    panel.classList.toggle('is-collapsed', content.hidden);
  };

  return panel;
}

function makeChart(zoom: (factor: number, anchor: number) => void, pan: (direction: number) => void) {
  let plot!: HTMLDivElement;
  let line!: SVGPolylineElement;
  let marker!: HTMLSpanElement;
  let tip!: HTMLOutputElement;
  let lowLabel!: HTMLSpanElement;
  let highLabel!: HTMLSpanElement;
  let startLabel!: HTMLSpanElement;
  let endLabel!: HTMLSpanElement;
  let middleLabel!: HTMLSpanElement;
  let zoomIn!: HTMLButtonElement;
  let zoomOut!: HTMLButtonElement;
  let earlier!: HTMLButtonElement;
  let later!: HTMLButtonElement;
  const el = (
    <div class="wp-hist__chart">
      <div class="wp-hist__tools">
        <button type="button" ref={earlier} l:aria-label="history.earlier"
          onclick={() => { pan(-1); }}>‹</button>
        <button type="button" ref={zoomOut} l:aria-label="history.zoomOut"
          onclick={() => { zoom(2, 1); }}>−</button>
        <button type="button" ref={zoomIn} l:aria-label="history.zoomIn"
          onclick={() => { zoom(0.5, 1); }}>+</button>
        <button type="button" ref={later} l:aria-label="history.later"
          onclick={() => { pan(1); }}>›</button>
      </div>
      <div
        class="wp-hist__plot"
        tabindex="0"
        role="group"
        l:aria-label="history.chart"
        ref={plot}
      >
        <svg viewBox="0 0 1000 100" aria-hidden="true">
          <polyline class="wp-hist__line" ref={line} />
        </svg>
        <span class="wp-hist__high" ref={highLabel} />
        <span class="wp-hist__low" ref={lowLabel} />
        <span class="wp-hist__marker" hidden ref={marker} />
      </div>
      <div class="wp-hist__axis">
        <span ref={startLabel} />
        <span ref={middleLabel} />
        <span ref={endLabel} />
      </div>
      <output class="wp-hist__tip" ref={tip} />
    </div>
  ) as HTMLDivElement;
  line.ownerSVGElement!.setAttribute('preserveAspectRatio', 'none');
  let points: HeartRatePoint[] = [];
  let start = 0;
  let span = HOUR;
  let low = 0;
  let high = 1;
  let selected = -1;
  let formatter = new Intl.DateTimeFormat();
  const x = (p: HeartRatePoint) => (p.timestampMs - start) / span;
  const y = (p: HeartRatePoint) => 1 - (p.bpm - low) / (high - low);
  const inspect = (index: number) => {
    const p = points[index];
    selected = index;
    marker.hidden = !p;
    tip.textContent = p
      ? formatter.format(p.timestampMs) + ' · ' + p.bpm + ' ' + t('hr.unit')
      : '';
    if (p) {
      marker.style.left = 100 * x(p) + '%';
      marker.style.top = 100 * y(p) + '%';
    }
  };
  plot.onpointermove = (event) => {
    if (points.length === 0) {
      return;
    }
    const bounds = plot.getBoundingClientRect();
    const target =
      start + (span * (event.clientX - bounds.left)) / bounds.width;
    let index = 0;
    for (let i = 1; i < points.length; i++) {
      if (
        Math.abs(points[i].timestampMs - target) <
        Math.abs(points[index].timestampMs - target)
      ) {
        index = i;
      }
    }
    inspect(index);
  };
  plot.addEventListener('wheel', (event) => {
    if (event.deltaY === 0) {
      return;
    }
    event.preventDefault();
    const bounds = plot.getBoundingClientRect();
    zoom(event.deltaY < 0 ? 0.5 : 2, Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)));
  }, { passive: false });
  plot.onfocus = () => {
    inspect(points.length - 1);
  };
  const hideTip = () => {
    inspect(points.length === 1 ? 0 : -1);
  };
  plot.onblur = hideTip;
  plot.onpointerleave = () => {
    if (!plot.matches(':focus')) {
      hideTip();
    }
  };
  plot.onkeydown = (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      inspect(
        Math.max(
          0,
          Math.min(
            points.length - 1,
            selected + (event.key === 'ArrowRight' ? 1 : -1),
          ),
        ),
      );
    }
  };
  const render = (
    data: HeartRatePoint[],
    windowMs: number,
    end: number,
    rangeStart: number,
    rangeEnd: number,
    date: Intl.DateTimeFormat,
  ) => {
    points = data;
    formatter = date;
    span = windowMs;
    start = end - span;
    zoomIn.disabled = span <= 60_000;
    zoomOut.disabled = span >= rangeEnd - rangeStart;
    earlier.disabled = start <= rangeStart;
    later.disabled = end >= rangeEnd;
    for (const button of [earlier, zoomOut, zoomIn, later]) {
      button.title = button.getAttribute('aria-label') ?? '';
    }
    const bpms = data.map((point) => point.bpm);
    low = data.length > 0 ? Math.max(0, Math.min(...bpms) - 2) : 0;
    high = data.length > 0 ? Math.max(...bpms) + 2 : 1;
    line.setAttribute(
      'points',
      data.map((p) => 1000 * x(p) + ',' + 100 * y(p)).join(' '),
    );
    const axis = new Intl.DateTimeFormat(
      document.documentElement.lang || undefined,
      span <= HOUR
        ? { hour: '2-digit', minute: '2-digit', second: span <= 5 * 60_000 ? '2-digit' : undefined }
        : {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          },
    );
    startLabel.textContent = axis.format(start);
    middleLabel.textContent = span <= HOUR ? axis.format(start + span / 2) : '';
    endLabel.textContent = axis.format(end);
    highLabel.textContent = data.length > 0 ? String(high) : '';
    lowLabel.textContent = data.length > 0 ? String(low) : '';
    inspect(
      points.length === 1 || plot.matches(':focus') ? points.length - 1 : -1,
    );
  };

  return { el, render };
}

export const createHeartRateHistory = (): Page => {
  let address: string | null = null;
  let range: HistoryRange = 'hour';
  let page = 0;
  let endMs = 0;
  let chartSpan = HOUR;
  let pinnedEnd: number | null = null;
  let chartEnd = 0;
  let recordsEnd = 0;
  let displayedEnd = 0;
  let recordsCount = 0;
  let revision = 0;
  let refreshAfterReply = false;
  let viewChanged = false;
  let pending = false;
  let summary!: HTMLDivElement;
  let refresh!: HTMLButtonElement;
  let message!: HTMLParagraphElement;
  let panels!: HTMLDivElement;
  let tbody!: HTMLTableSectionElement;
  let previous!: HTMLButtonElement;
  let next!: HTMLButtonElement;
  let indicator!: HTMLSpanElement;
  let paging!: HTMLDivElement;
  const stats = (['min', 'max', 'average'] as const).map((key) => {
    let number!: HTMLElement;
    const el = (
      <div>
        <span l:text={`history.${key}`} />
        <strong ref={number} />
      </div>
    );

    return { key, number, el };
  });
  const query = (reset: boolean, background = false) => {
    if (!address) {
      return;
    }
    if (reset) {
      page = 0;
    }
    if (pending) {
      viewChanged = true;

      return;
    }
    endMs = Date.now();
    chartEnd = Math.max(endMs - durations[range] + chartSpan, Math.min(pinnedEnd ?? endMs, endMs));
    refreshAfterReply = false;
    pending = true;
    if (!background) {
      refresh.disabled = true;
      previous.disabled = true;
      next.disabled = true;
      message.hidden = false;
      message.textContent = t('history.loading');
      panels.hidden = true;
      for (const stat of stats) {
        stat.number.textContent = '—';
      }
    }
    post({
      type: 'getHeartRateHistory',
      value: {
        range,
        chartSpanMs: chartSpan,
        chartEndMs: chartEnd,
        recordsEndMs: page === 0 ? endMs : recordsEnd,
        endMs,
        page,
        address,
        requestId: ++store.historyRequestId,
      },
    });
  };
  const filter = createSegmented<HistoryRange>({
    name: 'history-range',
    legend: 'history.range',
    items: (['hour', 'day', 'week', 'month'] as const).map((value) => ({
      value,
      label: `history.${value}`,
    })),
    onChange: (value) => {
      range = value;
      chartSpan = durations[range];
      pinnedEnd = null;
      query(true);
    },
  });
  filter.set(range);
  const moveChart = (span: number, end: number) => {
    chartSpan = span;
    pinnedEnd = end >= endMs ? null : Math.max(endMs - durations[range] + span, Math.round(end));
    chartEnd = pinnedEnd ?? endMs;
    query(false, true);
  };
  const chart = makeChart((factor, anchor) => {
    const span = Math.max(60_000, Math.min(durations[range], Math.round(chartSpan * factor)));
    if (span !== chartSpan) {
      moveChart(span, chartEnd + (span - chartSpan) * (1 - anchor));
    }
  }, (direction) => {
    moveChart(chartSpan, chartEnd + direction * chartSpan);
  });
  const records = (
    <div class="wp-hist__records">
      <div class="wp-hist__scroll">
        <table>
          <thead>
            <tr>
              <th l:text="history.time" />
              <th l:text="hr.unit" />
            </tr>
          </thead>
          <tbody ref={tbody} />
        </table>
      </div>
      <div class="wp-hist__paging" ref={paging}>
        <button
          type="button"
          class="wp-iconbtn"
          ref={previous}
          l:aria-label="history.previous"
          onclick={() => {
            page--;
            query(false);
          }}
        >
          <Icon name="chevron-left" />
        </button>
        <span ref={indicator} />
        <button
          type="button"
          class="wp-iconbtn"
          ref={next}
          l:aria-label="history.next"
          onclick={() => {
            if (page === 0) {
              recordsEnd = displayedEnd;
            }
            page++;
            query(false);
          }}
        >
          <Icon name="chevron-right" />
        </button>
      </div>
    </div>
  ) as HTMLDivElement;
  const el = (
    <div class="wp-page wp-hist">
      {filter.el}
      <div class="wp-hist__stats" ref={summary} />
      <button
        type="button"
        class="wp-history-link wp-hist__refresh"
        ref={refresh}
        onclick={() => {
          query(true);
        }}
        l:text="history.refresh"
      />
      <p role="status" class="wp-hist__status" ref={message} />
      <div class="wp-hist__panels" ref={panels}>
        {makePanel('chart', chart.el)}
        {makePanel('records', records)}
      </div>
    </div>
  ) as HTMLDivElement;
  summary.append(...stats.map((s) => s.el));
  const render = () => {
    const device = current();
    if (!device) {
      return;
    }
    if (address !== device.id) {
      address = device.id;
      revision = store.historyRevision;
      pinnedEnd = null;
      query(true);

      return;
    }
    if (revision !== store.historyRevision) {
      revision = store.historyRevision;
      refreshAfterReply = true;
      if (!pending) {
        query(false, true);

        return;
      }
    }
    const result = store.history;
    if (!result || result.requestId !== store.historyRequestId) {
      return;
    }
    pending = false;
    if (viewChanged) {
      viewChanged = false;
      query(false, true);

      return;
    }
    refresh.disabled = false;
    const locale = document.documentElement.lang || undefined;
    const date = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    for (const stat of stats) {
      const value = result[stat.key];
      stat.number.textContent =
        value === null ? '—' : number.format(value) + ' ' + t('hr.unit');
    }
    const empty = !!result.error || (result.count === 0 && result.rows.length === 0);
    setHidden(message, !empty);
    setHidden(panels, empty);
    if (empty) {
      message.textContent = t(result.error ? 'history.error' : 'history.empty');
      if (refreshAfterReply) {
        query(false, true);
      }

      return;
    }
    chart.render(result.points, chartSpan, chartEnd, endMs - durations[range], endMs, date);
    tbody.replaceChildren(
      ...result.rows.map((p) => (
        <tr>
          <td>{date.format(p.timestampMs)}</td>
          <td>{String(p.bpm)}</td>
        </tr>
      )),
    );
    if (page === 0) {
      recordsCount = result.count;
      displayedEnd = endMs;
    }
    const pages = Math.ceil(recordsCount / PAGE_SIZE);
    previous.disabled = page === 0;
    next.disabled = page + 1 >= pages;
    paging.hidden = pages <= 1;
    indicator.textContent = t('history.page', { page: page + 1, pages });
    if (refreshAfterReply) {
      query(false, true);
    }
  };

  return {
    el,
    sections: { history: render },
    leave: () => {
      pending = false;
      viewChanged = false;
      refreshAfterReply = false;
      address = null;
      store.history = null;
      store.historyRequestId++;
    },
  };
};
