import { t } from './i18n';
import type {
  Batteries,
  Capability,
  Conn,
  Device,
  DeviceId,
  HeartRateHistory,
  HostToMain,
  HotkeyAction,
  HotkeyItem,
  Hotkeys,
  Language,
  MicCatalog,
  MicConfig,
  MicMode,
  MicSlot,
  MicStatus,
  Mixer,
  State,
  ToastId,
  UpdateInfo,
} from './protocol';

export type Section =
  | 'page'
  | 'title'
  | 'hero'
  | 'menu'
  | 'nc'
  | 'mic'
  | 'features'
  | 'history'
  | 'controls'
  | 'windows'
  | 'langs'
  | 'firstRun'
  | 'update'
  | 'mixer'
  | 'hotkeys';
type Entry = Device & { capSet: Set<Capability> };

const BATTERY_PARTS = {
  left: 'left',
  right: 'right',
  case: 'case',
  headphone: 'max',
} as const;
const DEVICE_SECTIONS: Section[] = [
  'page',
  'hero',
  'menu',
  'nc',
  'mic',
  'features',
  'history',
  'controls',
  'windows',
];
const ALL_SECTIONS: Section[] = [
  ...DEVICE_SECTIONS,
  'title',
  'langs',
  'firstRun',
  'update',
  'mixer',
  'hotkeys',
];

export const store = {
  ready: false,
  history: null as HeartRateHistory | null,
  historyRequestId: 0,
  historyRevision: 0,
  devices: [] as Entry[],
  byId: new Map<DeviceId, Entry>(),
  attached: null as DeviceId | null,
  selected: null as DeviceId | null,
  state: null as State | null,
  stateCaps: new Set<Capability>(),
  mic: 'notActive' as MicStatus,
  startup: false,
  firstRun: false,
  // The PC's only Bluetooth adapters aren't connected over USB (error B3).
  adapterUnsupported: false,
  // usbip-win2 was installed and works only after a Windows restart.
  restartPending: false,
  update: {
    version: '',
    available: null,
    status: 'idle',
    checked: false,
    auto: true,
    dismissed: null,
  } as UpdateInfo,
  language: '',
  languages: [] as Language[],
  languageByCode: new Map<string, Language>(),
  windowsLanguageName: '',
  micCatalog: {
    standard: [],
    voiceIsolation: [],
    wideSpectrum: [],
    enhancement: [],
  } as MicCatalog,
  micConfig: {
    modes: [],
    models: { standard: '', voiceIsolation: '', wideSpectrum: '' },
    enhancement: null,
  } as MicConfig,
  micEnabled: new Set<MicMode>(),
  mixer: {
    devices: [],
    enabled: true,
    hideDisconnected: false,
    hideDisabled: false,
  } as Mixer,
  hotkeySounds: true,
  hotkeys: new Map<HotkeyAction, HotkeyItem>(),
  micLoading: { mode: null, enhancement: null } as Record<
    MicSlot,
    string | null
  >,
  lastBattery: new Map<DeviceId, Batteries>(),
  lowSaid: new Set<string>(),
  handsFreeApplying: new Set<DeviceId>(),
  announce: '',
  toast: null as ToastId | null,
  toastDevice: null as DeviceId | null,
  toastCode: null as string | null,
  relabel: false,
};

const UPDATE_LABEL = {
  idle: 'update.available',
  checking: 'update.checking',
  downloading: 'update.downloading',
  ready: 'update.ready',
  installing: 'update.installing',
} as const;
// Updater activity for a newer version if there is one, else "up to date" once a check has finished.
export const updateText = (): string => {
  const u = store.update;

  if (u.status === 'checking') {
    return t('update.checking');
  }
  if (u.available) {
    return t(UPDATE_LABEL[u.status], { version: u.available });
  }

  return u.checked ? t('update.upToDate') : '';
};

export const dirty = new Set<Section>();
export const mark = (...sections: Section[]): void => {
  for (const s of sections) {
    dirty.add(s);
  }
};

const NEXT_MODE: Record<MicMode, MicMode> = {
  voiceIsolation: 'standard',
  standard: 'wideSpectrum',
  wideSpectrum: 'voiceIsolation',
};
export const effectiveMode = (saved: MicMode): MicMode => {
  let mode = saved;
  for (let i = 0; i < 3 && !store.micEnabled.has(mode); i++) {
    mode = NEXT_MODE[mode];
  }

  return mode;
};
export const applyMicConfig = (config: MicConfig): void => {
  store.micConfig = config;
  store.micEnabled = new Set(config.modes);
  mark('mic');
};

const applyHotkeys = (hotkeys: Hotkeys): void => {
  store.hotkeySounds = hotkeys.sounds;
  store.hotkeys.clear();
  for (const item of hotkeys.items) {
    store.hotkeys.set(item.action, item);
  }
  mark('hotkeys');
};

export const current = (): Entry | null =>
  store.selected === null ? null : (store.byId.get(store.selected) ?? null);
export const live = (d: Entry): State | null =>
  d.conn === 'connected' && d.id === store.attached ? store.state : null;
export const capsOf = (d: Entry): Set<Capability> =>
  live(d) ? store.stateCaps : d.capSet;
// The WPods mic's name in Windows is "Headset (<label>, <AirPods name>)": "HD" for models without the stereo mic.
export const micLabel = (d: Entry | null): string =>
  d !== null && capsOf(d).has('noStereoMic') ? 'HD' : 'A2DP';

const disconnecting = new Set<DeviceId>();
const MASKED = new Set<Conn>(['connected', 'reconnecting', 'connecting']);
let lastDevices: Device[] = [];

export const beginDisconnect = (id: DeviceId): void => {
  disconnecting.add(id);
  const d = store.byId.get(id);
  if (d) {
    d.conn = 'notConnected';
  }
};

const applyDevices = (devices: Device[], attached: DeviceId | null): void => {
  lastDevices = devices;
  store.devices = [];
  store.byId.clear();
  for (const d of devices) {
    const entry = { ...d, capSet: new Set(d.caps) };
    if (disconnecting.has(d.id)) {
      if (MASKED.has(d.conn)) {
        entry.conn = 'notConnected';
      } else {
        disconnecting.delete(d.id);
      }
    }
    store.devices.push(entry);
    store.byId.set(d.id, entry);
  }
  if (attached !== store.attached) {
    store.attached = attached;
    store.lowSaid.clear();
    if (attached) {
      store.selected = attached;
    }
  }
  if (store.selected === null || !store.byId.has(store.selected)) {
    store.selected = store.attached ?? devices[0]?.id ?? null;
  }
  mark(...DEVICE_SECTIONS);
};

const applyBattery = (battery: Batteries): void => {
  if (!store.state || store.attached === null) {
    return;
  }
  store.state.battery = battery;
  store.lastBattery.set(store.attached, battery);
  const name = store.byId.get(store.attached)?.name ?? '';
  let said = '';
  for (const [part, ring] of Object.entries(BATTERY_PARTS)) {
    const b = battery[part as keyof Batteries];
    if (!b) {
      continue;
    }
    if (b.charging || b.pct >= 10) {
      store.lowSaid.delete(part);
    } else if (!store.lowSaid.has(part)) {
      store.lowSaid.add(part);
      said +=
        (said ? '. ' : '') +
        t('battery.low', { name, part: t(`battery.${ring}`), pct: b.pct });
    }
  }
  if (said) {
    store.announce = said;
  }
  mark('hero');
};

const applyState = (state: State | null): void => {
  store.state = state;
  store.stateCaps = new Set(state?.caps);
  if (state) {
    applyBattery(state.battery);
  }
  mark('hero', 'nc', 'mic', 'features', 'controls', 'windows');
};

export const apply = (msg: HostToMain): void => {
  const st = store.state;
  switch (msg.type) {
    case 'init':
      store.historyRevision++;
      store.startup = msg.startup;
      store.firstRun = msg.firstRun;
      store.adapterUnsupported = msg.adapterUnsupported;
      store.restartPending = msg.restartPending;
      store.update = msg.update;
      store.language = msg.language;
      store.languages = msg.languages;
      store.languageByCode.clear();
      for (const l of msg.languages) {
        store.languageByCode.set(l.code, l);
      }
      store.windowsLanguageName = msg.windowsLanguageName;
      store.micCatalog = msg.micCatalog;
      applyMicConfig(msg.micConfig);
      store.mixer = msg.mixer;
      applyHotkeys(msg.hotkeys);
      store.micLoading.mode = null;
      store.micLoading.enhancement = null;
      store.mic = msg.mic;
      store.attached = msg.attached;
      store.selected = msg.selected ?? msg.attached;
      applyDevices(msg.devices, msg.attached);
      applyState(msg.state);
      store.ready = true;
      mark(...ALL_SECTIONS);
      break;
    case 'labels':
      store.relabel = true;
      mark(...ALL_SECTIONS);
      break;
    case 'devices':
      applyDevices(msg.devices, msg.attached);
      break;
    case 'state':
      applyState(msg.state);
      break;
    case 'battery':
      applyBattery(msg.battery);
      break;
    case 'ear':
      if (st) {
        st.ear = msg.ear;
        mark('hero', 'nc');
      }
      break;
    case 'listeningMode':
      if (st) {
        st.listeningMode = msg.listeningMode;
        mark('nc');
      }
      break;
    case 'settings':
      if (st) {
        Object.assign(st, msg.settings);
        mark('nc', 'mic', 'features', 'controls');
      }
      break;
    case 'heartRate':
      if (st) {
        st.heartRate = msg.heartRate;
        st.heartRateBpm = msg.heartRateBpm;
        mark('features');
      }
      break;
    case 'heartRateSaved':
      if (msg.address === store.selected) {
        store.historyRevision++;
        mark('history');
      }
      break;
    case 'heartRateHistory':
      if (msg.requestId === store.historyRequestId) {
        store.history = msg;
        mark('history');
      }
      break;
    case 'caps':
      if (st) {
        st.caps = msg.caps;
        store.stateCaps = new Set(msg.caps);
        mark('hero', 'nc', 'mic', 'features', 'controls');
      }
      break;
    case 'checking':
      if (st) {
        st.checking = msg.checking;
        st.ready = msg.ready;
        mark('nc', 'mic', 'features', 'controls');
      }
      break;
    case 'hostSettings': {
      const d = store.byId.get(msg.id);
      if (msg.handsFreeApplying) {
        store.handsFreeApplying.add(msg.id);
      } else {
        store.handsFreeApplying.delete(msg.id);
      }
      if (d) {
        d.host = msg.host;
        mark('mic', 'windows', 'controls');
      }
      break;
    }
    case 'mic':
      store.mic = msg.status;
      mark('mic');
      break;
    case 'micConfig':
      applyMicConfig(msg.config);
      break;
    case 'micStage':
      store.micLoading[msg.slot] = msg.state === 'loading' ? msg.id : null;
      mark('mic');
      break;
    case 'mixer':
      store.mixer = msg.mixer;
      mark('mixer');
      break;
    case 'hotkeys':
      applyHotkeys(msg.hotkeys);
      break;
    case 'update':
      store.update = msg.update;
      mark('update');
      break;
    case 'adapter':
      store.adapterUnsupported = msg.unsupported;
      mark('page');
      break;
    case 'restart':
      store.restartPending = msg.pending;
      mark('page');
      break;
    case 'prefs':
      if (msg.startup !== undefined) {
        store.startup = msg.startup;
      }
      mark('windows', 'firstRun');
      break;
    case 'toast':
      store.toast = msg.toast;
      store.toastDevice = msg.device;
      store.toastCode = msg.code ?? null;
      if (
        msg.toast === 'disconnectFailed' &&
        msg.device !== null &&
        disconnecting.delete(msg.device)
      ) {
        applyDevices(lastDevices, store.attached);
      }
      break;
    default:
      break;
  }
};
