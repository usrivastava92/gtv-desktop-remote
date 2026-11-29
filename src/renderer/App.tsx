import { useEffect, useRef, useState } from 'react';

import { downsampleTo8kMono, toBase64 } from '../shared/audio';
import { isMacDesktop, microphonePermissionHelp } from '../shared/desktopPolicy';
import type {
  BootstrapState,
  DeviceCapabilities,
  DeviceDraft,
  DiscoveredDevice,
  DeviceState,
  RemoteCommand,
  ProviderIcon,
  RemoteCommandSource,
  SavedDevice,
} from '../shared/types';

import { useDeviceScanner } from './hooks/useDeviceScanner';
import { useHomePress } from './hooks/useHomePress';
import { usePairingFlow } from './hooks/usePairingFlow';
import { useRemoteSession } from './hooks/useRemoteSession';
import { useUpdaterStatus } from './hooks/useUpdaterStatus';
import {
  derivePairedNetworkDevices,
  deriveUnpairedNetworkDevices,
  findDiscoveredForSaved as findDiscoveredForSavedPure,
  resolveSelectedDevice,
  type DevicePickerSelection as DevicePickerSelectionFromLib,
} from './lib/deviceSelection';
import {
  classes,
  DEFAULT_PAIRING_STEP,
  isEditableTarget,
  isPairCodeComplete,
  sanitizePairCode,
  shouldRestartPairingFlow,
  supportsAssistantVoice,
  supportsCommand,
} from './lib/pure';
import { KEYBOARD_COMMAND_MAP } from './lib/remoteCommands';
import { Preferences } from './Preferences';
import { resolveProviderIcon } from './providerIcons';

const initialDraft: DeviceDraft = {
  name: '',
  host: '',
  adbPort: 5555,
  pairingPort: 0,
};

const ASSISTANT_VOICE_MIN_CHUNK_BYTES = 8 * 1024;
const ASSISTANT_VOICE_INITIAL_CHUNK_BYTES = 8 * 1024;
const ASSISTANT_VOICE_STREAM_CHUNK_BYTES = 20 * 1024;

type DevicePickerSelection = DevicePickerSelectionFromLib;

type IconName =
  | ProviderIcon
  | 'devices'
  | 'dropdown'
  | 'disconnect'
  | 'trash'
  | 'cast'
  | 'refresh'
  | 'plus'
  | 'minus'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'back'
  | 'keyboard'
  | 'settings'
  | 'sun'
  | 'moon'
  | 'play'
  | 'power'
  | 'volumeUp'
  | 'volumeDown'
  | 'remote';

function getDesktopApi() {
  const api = window.gtvRemote;

  if (!api) {
    throw new Error(
      'Desktop bridge unavailable. Restart the app after the Electron preload finishes compiling.'
    );
  }

  return api;
}

function Icon({ name, className }: { name: IconName; className?: string }) {
  const props = {
    className,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };

  switch (name) {
    case 'sun':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2V4M12 20V22M2 12H4M20 12H22M4.9 4.9L6.3 6.3M17.7 17.7L19.1 19.1M4.9 19.1L6.3 17.7M17.7 6.3L19.1 4.9" />
        </svg>
      );
    case 'moon':
      return (
        <svg {...props}>
          <path d="M20.5 14A8.5 8.5 0 0 1 10 3.5 8.5 8.5 0 1 0 20.5 14Z" />
        </svg>
      );
    case 'devices':
      return (
        <svg {...props}>
          <rect x="3.5" y="5" width="11" height="8" rx="1.8" />
          <path d="M1.75 18.5H16.25" />
          <path d="M9 13V18.5" />
          <rect x="16.5" y="7.5" width="5.75" height="11.5" rx="1.6" />
          <circle cx="19.4" cy="16.4" r="0.7" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'dropdown':
      return (
        <svg {...props}>
          <path d="M6.5 9.5L12 15L17.5 9.5" />
        </svg>
      );
    case 'disconnect':
      return (
        <svg {...props}>
          <path d="M8.5 8.5L15.5 15.5" />
          <path d="M15.5 8.5L8.5 15.5" />
          <path d="M5 12C5 8.134 8.134 5 12 5" />
          <path d="M19 12C19 15.866 15.866 19 12 19" />
        </svg>
      );
    case 'trash':
      return (
        <svg {...props}>
          <path d="M4.5 7H19.5" />
          <path d="M9.5 4.5H14.5" />
          <path d="M7 7L8 19H16L17 7" />
          <path d="M10 10V16" />
          <path d="M14 10V16" />
        </svg>
      );
    case 'tv':
      return (
        <svg {...props}>
          <rect x="4" y="5.5" width="16" height="10.5" rx="2" />
          <path d="M9 19H15" />
          <path d="M12 16.5V19" />
        </svg>
      );
    case 'cast':
      return (
        <svg {...props}>
          <path d="M4 17.5A2.5 2.5 0 0 1 6.5 20" />
          <path d="M4 12.5A7.5 7.5 0 0 1 11.5 20" />
          <path d="M4 7.5A12.5 12.5 0 0 1 16.5 20" />
          <path d="M4 5H20V19" />
        </svg>
      );
    case 'refresh':
      return (
        <svg {...props}>
          <path d="M20 11A8 8 0 0 0 6.3 5.4" />
          <path d="M6 2.5V6.5H10" />
          <path d="M4 13A8 8 0 0 0 17.7 18.6" />
          <path d="M18 21.5V17.5H14" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...props}>
          <path d="M12 5V19" />
          <path d="M5 12H19" />
        </svg>
      );
    case 'minus':
      return (
        <svg {...props}>
          <path d="M5 12H19" />
        </svg>
      );
    case 'up':
      return (
        <svg {...props}>
          <path d="M6 14L12 8L18 14" />
        </svg>
      );
    case 'down':
      return (
        <svg {...props}>
          <path d="M6 10L12 16L18 10" />
        </svg>
      );
    case 'left':
      return (
        <svg {...props}>
          <path d="M14 6L8 12L14 18" />
        </svg>
      );
    case 'right':
      return (
        <svg {...props}>
          <path d="M10 6L16 12L10 18" />
        </svg>
      );
    case 'home':
      return (
        <svg {...props}>
          <path d="M4.5 10.5L12 4L19.5 10.5" />
          <path d="M7 9.5V19H17V9.5" />
        </svg>
      );
    case 'back':
      return (
        <svg {...props}>
          <path d="M10 7L5 12L10 17" />
          <path d="M6 12H15.5C18 12 20 14 20 16.5C20 19 18 21 15.5 21" />
        </svg>
      );
    case 'keyboard':
      return (
        <svg {...props}>
          <rect x="3.5" y="6" width="17" height="12" rx="2" />
          <path d="M6.5 10H6.6" />
          <path d="M9.5 10H9.6" />
          <path d="M12.5 10H12.6" />
          <path d="M15.5 10H15.6" />
          <path d="M6.5 13H6.6" />
          <path d="M9.5 13H15.5" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="3" />
          <path d="m9.5 3-.5 2a7 7 0 0 0-1.6.9l-2-.6-2.5 4.3 1.5 1.4a7 7 0 0 0 0 1.9l-1.5 1.4 2.5 4.3 2-.6A7 7 0 0 0 9 19l.5 2h5l.5-2a7 7 0 0 0 1.6-.9l2 .6 2.5-4.3-1.5-1.4a7 7 0 0 0 0-1.9l1.5-1.4-2.5-4.3-2 .6A7 7 0 0 0 15 5l-.5-2Z" />
        </svg>
      );
    case 'play':
      return (
        <svg {...props}>
          <path d="M9 7L17 12L9 17Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'power':
      return (
        <svg {...props}>
          <path d="M12 3.5V11" />
          <path d="M7.2 6.5A6.5 6.5 0 1 0 16.8 6.5" />
        </svg>
      );
    case 'volumeUp':
      return (
        <svg {...props}>
          <path d="M5 10H8L12 6V18L8 14H5Z" />
          <path d="M15 9C16.3 10.1 16.3 13.9 15 15" />
          <path d="M17.7 6.8C20 8.7 20 15.3 17.7 17.2" />
        </svg>
      );
    case 'volumeDown':
      return (
        <svg {...props}>
          <path d="M5 10H8L12 6V18L8 14H5Z" />
          <path d="M15.8 10.2L18.2 13.8" />
          <path d="M18.2 10.2L15.8 13.8" />
        </svg>
      );
    case 'remote':
      return (
        <svg {...props}>
          <rect x="8" y="4" width="8" height="16" rx="3" />
          <path d="M7 3C9.2 1.2 14.8 1.2 17 3" />
          <path d="M5 6C8.2 3.8 15.8 3.8 19 6" />
          <circle cx="12" cy="16" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'apple':
      return (
        <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M17.1 12.3c0-2 1.6-3 1.7-3.1-1-1.5-2.6-1.7-3.2-1.7-1.4-.1-2.7.8-3.4.8-.7 0-1.8-.8-2.9-.8-1.5 0-2.9.9-3.7 2.2-1.6 2.7-.4 6.8 1.1 9 .7 1.1 1.6 2.2 2.7 2.1 1.1 0 1.5-.7 2.9-.7 1.3 0 1.7.7 2.9.7s1.9-1.1 2.7-2.1c.8-1.2 1.2-2.4 1.2-2.5-.1 0-2.3-.9-2.3-3.9ZM14.8 6c.6-.8 1.1-1.9 1-3-.9 0-2.1.6-2.8 1.4-.6.7-1.2 1.8-1 2.9 1 .1 2.1-.5 2.8-1.3Z" />
        </svg>
      );
    case 'fire-tv':
      return (
        <svg className={className} viewBox="0 0 64 48" fill="none" aria-hidden>
          <g stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 27V10c0-4 3-5 6-4M3 14h10M18 14v13M25 27V14m0 5c0-4 3-5 6-5M36 21h9c0-9-10-9-10 0 0 7 5 8 9 5" />
            <path d="M49 10v12c0 4 1 5 4 5M46 14h7M55 14l4 13 4-13" />
          </g>
          <circle cx="18" cy="8" r="1.8" fill="currentColor" />
          <path
            d="M9 35c12 8 31 8 45-1M48 33l7 1-2 6"
            stroke="#FF9900"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'assistant':
      return (
        <svg className={className} viewBox="0 0 28 24" fill="none" aria-hidden>
          <circle cx="8" cy="12" r="6" fill="#4285F4" />
          <circle cx="16.4" cy="10.3" r="3.9" fill="#EA4335" />
          <circle cx="16.4" cy="17" r="4.5" fill="#FBBC05" />
          <circle cx="21.5" cy="7" r="2.1" fill="#34A853" />
        </svg>
      );
    default:
      return null;
  }
}

function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window === 'undefined') return 'dark';
    try {
      return window.localStorage.getItem('gtv-remote.theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('gtv-remote.theme', theme);
    } catch {
      // Ignore storage failures; theme switching still works for this session.
    }
  }, [theme]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const [bootstrap, setBootstrap] = useState<BootstrapState>({
    devices: [],
    deviceState: {
      status: 'idle',
      message: 'Loading...',
    },
  });
  const [selectedDeviceKey, setSelectedDeviceKey] = useState('');
  const {
    pairCode,
    setPairCode,
    pairingDeviceId,
    setPairingDeviceId,
    pairingReady,
    setPairingReady,
    pairCodeInputRef,
    submitPairCode,
  } = usePairingFlow();
  const [textInput, setTextInput] = useState('');
  const [textInputOpen, setTextInputOpen] = useState(false);
  const [capabilities, setCapabilities] = useState<DeviceCapabilities>({
    textInput: false,
    powerToggle: true,
  });
  const [devicePickerOpen, setDevicePickerOpen] = useState(true);
  const {
    busy,
    setBusy,
    handleCommand: dispatchCommand,
  } = useRemoteSession((error: Error) => {
    setBootstrap((current) => ({
      ...current,
      deviceState: {
        ...current.deviceState,
        status: 'error',
        message: error.message,
      },
    }));
  });
  const { discoveredDevices, setDiscoveredDevices, scanning, handleScanDevices } =
    useDeviceScanner();
  const [bridgeReady, setBridgeReady] = useState(false);
  const [assistantStatus, setAssistantStatus] = useState<'idle' | 'active' | 'error'>('idle');
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [dismissedRollbackVersion, setDismissedRollbackVersion] = useState<string | null>(null);
  const [suppressedRollbackVersion, setSuppressedRollbackVersion] = useState<string | null>(() => {
    if (typeof window === 'undefined') {
      return null;
    }
    try {
      return window.localStorage.getItem('gtv-remote.suppressedRollbackVersion');
    } catch {
      return null;
    }
  });
  const [updaterToast, setUpdaterToast] = useState<string | null>(null);
  const { updaterStatus, setUpdaterStatus, refreshUpdaterStatusInBackground } = useUpdaterStatus(
    bridgeReady,
    suppressedRollbackVersion,
    setSuppressedRollbackVersion,
    dismissedRollbackVersion,
    setDismissedRollbackVersion
  );
  const assistantLongPressTimerRef = useRef<number | null>(null);
  const assistantStartingRef = useRef(false);
  const assistantStoppingRef = useRef(false);
  const assistantActiveRef = useRef(false);
  const assistantSessionTokenRef = useRef(0);
  const assistantVoiceSessionIdRef = useRef<number | null>(null);
  const assistantAudioContextRef = useRef<AudioContext | null>(null);
  const assistantMediaStreamRef = useRef<MediaStream | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const assistantProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const assistantAudioBufferRef = useRef<Uint8Array>(new Uint8Array(0));
  const assistantChunkQueueRef = useRef<Promise<void>>(Promise.resolve());
  const assistantChunkCountRef = useRef(0);
  const assistantFirstChunkSentRef = useRef(false);

  const findDiscoveredForSaved = (savedDevice: SavedDevice) =>
    findDiscoveredForSavedPure(savedDevice, discoveredDevices);
  const pairedNetworkDevices = derivePairedNetworkDevices(bootstrap.devices, discoveredDevices);
  const unpairedNetworkDevices = deriveUnpairedNetworkDevices(bootstrap.devices, discoveredDevices);
  const selectedDevice: DevicePickerSelection | undefined = resolveSelectedDevice(
    selectedDeviceKey,
    pairedNetworkDevices,
    unpairedNetworkDevices
  );

  const activeSavedDevice = bootstrap.deviceState.activeDeviceId
    ? bootstrap.devices.find((device) => device.id === bootstrap.deviceState.activeDeviceId)
    : undefined;
  const selectedSavedDevice =
    selectedDevice?.kind === 'saved' ? selectedDevice.savedDevice : undefined;
  const currentRemoteDevice = selectedSavedDevice ?? activeSavedDevice;
  const selectedPairedDeviceId = currentRemoteDevice?.id ?? pairingDeviceId;
  const currentRemoteDiscoveredDevice = currentRemoteDevice
    ? findDiscoveredForSaved(currentRemoteDevice)
    : undefined;
  const currentRemoteDeviceName = currentRemoteDiscoveredDevice?.name ?? currentRemoteDevice?.name;
  const _selectedDeviceName =
    currentRemoteDeviceName ??
    (selectedDevice?.kind === 'discovered' ? selectedDevice.discoveredDevice.name : undefined);
  const isConnected = bootstrap.deviceState.status === 'connected';
  const currentView = pairingReady
    ? 'pairing'
    : !devicePickerOpen &&
        currentRemoteDevice &&
        (isConnected || bootstrap.deviceState.status === 'connecting')
      ? 'remote'
      : 'devices';
  const remoteStatusLabel =
    currentView === 'remote'
      ? `${currentRemoteDeviceName ?? 'Choose Device'}, ${isConnected ? 'Connected' : bootstrap.deviceState.status}`
      : undefined;
  const bridgeDisabled = busy || !bridgeReady;
  const remoteDisabled = bridgeDisabled || !isConnected;
  const pairingStep = bootstrap.deviceState.pairing ?? DEFAULT_PAIRING_STEP;
  const pairCodeComplete = isPairCodeComplete(pairCode, pairingStep);
  const pairingDevice =
    bootstrap.devices.find((device) => device.id === pairingDeviceId) ?? currentRemoteDevice;
  const pairingIcon = resolveProviderIcon(pairingDevice?.platform, bootstrap.providers);
  const voiceDisabled = remoteDisabled || !supportsAssistantVoice(capabilities);
  const commandDisabled = (command: RemoteCommand) =>
    remoteDisabled || !supportsCommand(capabilities, command);
  function handleCommand(command: RemoteCommand, source: RemoteCommandSource = 'button') {
    if (!commandDisabled(command)) {
      dispatchCommand(command, source);
    }
  }
  const homeHoldSupported = capabilities.supportedCommands?.includes('home_hold') === true;
  const homePress = useHomePress({
    enabled: !settingsOpen && currentView === 'remote' && !commandDisabled('home'),
    holdSupported: homeHoldSupported,
    contextKey: `${currentView}:${selectedDeviceKey}:${bootstrap.deviceState.activeDeviceId ?? ''}`,
    onCommand: handleCommand,
  });
  const platformLabel = (platform = 'google-tv') =>
    bootstrap.providers?.find((provider) => provider.id === platform)?.name ??
    (platform === 'google-tv' ? 'Google TV' : platform);
  const frameHeaderClassName = classes(
    'ui-header',
    currentView === 'devices'
      ? 'ui-header-device'
      : currentView === 'pairing'
        ? 'ui-header-pairing'
        : 'ui-header-remote'
  );

  async function refreshState(): Promise<BootstrapState> {
    const [nextBootstrap, nextCapabilities] = await Promise.all([
      getDesktopApi().bootstrap(),
      getDesktopApi().capabilities(),
    ]);
    setCapabilities(nextCapabilities);
    setBootstrap(nextBootstrap);
    return nextBootstrap;
  }

  async function applyDeviceState(deviceState: DeviceState) {
    const nextCapabilities = await getDesktopApi().capabilities();
    setCapabilities(nextCapabilities);
    setBootstrap((current) => ({ ...current, deviceState }));
  }

  // Wrapped handleScanDevices from the hook to add App-level state updates
  const appHandleScanDevices = async (
    silent = false,
    activeDeviceId = bootstrap.deviceState.activeDeviceId
  ) => {
    try {
      const devices = await handleScanDevices();
      const nextBootstrap = await refreshState();
      const nextSavedDevices = nextBootstrap.devices;
      setSelectedDeviceKey((current) => {
        const validSavedKeys = nextSavedDevices.map((savedDevice) => `saved:${savedDevice.id}`);
        const validDiscoveredKeys = devices.map(
          (device: DiscoveredDevice) => `discovered:${device.id}`
        );

        if (validSavedKeys.includes(current) || validDiscoveredKeys.includes(current)) {
          return current;
        }

        if (activeDeviceId) {
          const resolvedActiveDeviceId = nextBootstrap.deviceState.activeDeviceId ?? activeDeviceId;
          const activeKey = `saved:${resolvedActiveDeviceId}`;
          if (validSavedKeys.includes(activeKey)) {
            return activeKey;
          }
        }

        return '';
      });

      if (!silent) {
        setBootstrap(() => ({
          ...nextBootstrap,
          deviceState: {
            ...nextBootstrap.deviceState,
            status:
              nextBootstrap.deviceState.status === 'error'
                ? 'error'
                : nextBootstrap.deviceState.status,
            message:
              devices.length > 0
                ? `Found ${String(devices.length)} device${devices.length > 1 ? 's' : ''}.`
                : 'No TV devices found on the local network.',
          },
        }));
      }
    } catch (error) {
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          status: 'error',
          message: (error as Error).message,
        },
      }));
    }
  };

  useEffect(() => {
    async function initialize() {
      try {
        const [nextBootstrap, nextUpdaterStatus] = await Promise.all([
          refreshState(),
          getDesktopApi().getUpdaterStatus(),
        ]);
        setUpdaterStatus(nextUpdaterStatus);
        setBridgeReady(true);
        setDevicePickerOpen(!nextBootstrap.deviceState.activeDeviceId);
        await appHandleScanDevices(true, nextBootstrap.deviceState.activeDeviceId);
      } catch (error) {
        setBridgeReady(false);
        setBootstrap((current) => ({
          ...current,
          deviceState: {
            status: 'error',
            message: (error as Error).message,
          },
        }));
      }
    }

    void initialize();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selectedDeviceKey && activeSavedDevice) {
      setSelectedDeviceKey(`saved:${activeSavedDevice.id}`);
    }
  }, [activeSavedDevice, selectedDeviceKey]);

  useEffect(() => {
    if (!bridgeReady || currentView !== 'devices') {
      return;
    }

    void refreshUpdaterStatusInBackground();
  }, [bridgeReady, currentView, refreshUpdaterStatusInBackground]);

  useEffect(() => {
    if (!bridgeReady) {
      return;
    }

    function syncUpdaterOnForeground() {
      if (document.visibilityState !== 'visible' || currentView !== 'devices') {
        return;
      }

      void refreshUpdaterStatusInBackground();
    }

    window.addEventListener('focus', syncUpdaterOnForeground);
    document.addEventListener('visibilitychange', syncUpdaterOnForeground);

    return () => {
      window.removeEventListener('focus', syncUpdaterOnForeground);
      document.removeEventListener('visibilitychange', syncUpdaterOnForeground);
    };
  }, [bridgeReady, currentView, refreshUpdaterStatusInBackground]);

  useEffect(() => {
    if (pairingReady) {
      pairCodeInputRef.current?.focus();
    }
  }, [pairingReady, pairCodeInputRef]);

  function clearAssistantLongPressTimer() {
    if (assistantLongPressTimerRef.current !== null) {
      window.clearTimeout(assistantLongPressTimerRef.current);
      assistantLongPressTimerRef.current = null;
    }
  }

  async function stopAssistantSession(captureError?: unknown) {
    clearAssistantLongPressTimer();
    if (assistantStoppingRef.current) {
      return;
    }
    assistantSessionTokenRef.current += 1;
    if (!assistantActiveRef.current) {
      return;
    }

    assistantStoppingRef.current = true;
    assistantActiveRef.current = false;
    const sessionId = assistantVoiceSessionIdRef.current;
    assistantVoiceSessionIdRef.current = null;
    const sentChunks = assistantChunkCountRef.current;
    const remaining = assistantAudioBufferRef.current;
    let chunkQueue = assistantChunkQueueRef.current;
    assistantAudioBufferRef.current = new Uint8Array(0);
    assistantChunkCountRef.current = 0;
    assistantFirstChunkSentRef.current = false;

    const processor = assistantProcessorRef.current;
    const stream = assistantMediaStreamRef.current;
    const context = assistantAudioContextRef.current;
    assistantProcessorRef.current = null;
    assistantMediaStreamRef.current = null;
    assistantAudioContextRef.current = null;
    let failure = captureError;
    try {
      if (processor) {
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        processor.onaudioprocess = null;
        processor.disconnect();
      }
      if (sessionId !== null && remaining.length > 0 && failure === undefined) {
        const finalSize = Math.max(ASSISTANT_VOICE_MIN_CHUNK_BYTES, remaining.length);
        const padded = new Uint8Array(finalSize);
        padded.set(remaining.subarray(0, finalSize));
        chunkQueue = chunkQueue.then(async () => {
          await getDesktopApi().sendAssistantVoiceChunk(sessionId, toBase64(padded));
        });
      }
      await chunkQueue;
    } catch (error) {
      failure ??= error;
    } finally {
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
      }
      // Backend cleanup must run even when the PCM queue has rejected.
      try {
        if (sessionId !== null) {
          await getDesktopApi().stopAssistantVoice(sessionId);
        }
      } catch (error) {
        failure ??= error;
      } finally {
        try {
          if (context && context.state !== 'closed') {
            await context.close();
          }
        } catch (error) {
          failure ??= error;
        } finally {
          assistantStoppingRef.current = false;
        }
      }
    }

    if (failure !== undefined) {
      setAssistantStatus('error');
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          ...current.deviceState,
          status: 'error',
          message: (failure as Error).message,
        },
      }));
    } else {
      setAssistantStatus('idle');
      if (sessionId !== null) {
        setBootstrap((current) => ({
          ...current,
          deviceState: {
            ...current.deviceState,
            message: `Assistant voice sent (${String(sentChunks)} chunk${sentChunks === 1 ? '' : 's'}).`,
          },
        }));
      }
    }
  }

  async function startAssistantSession() {
    if (
      assistantActiveRef.current ||
      assistantStartingRef.current ||
      assistantStoppingRef.current ||
      voiceDisabled ||
      currentView !== 'remote'
    ) {
      return;
    }

    assistantStartingRef.current = true;
    assistantActiveRef.current = true;
    const sessionToken = assistantSessionTokenRef.current + 1;
    assistantSessionTokenRef.current = sessionToken;
    assistantChunkQueueRef.current = Promise.resolve();
    assistantAudioBufferRef.current = new Uint8Array(0);
    assistantChunkCountRef.current = 0;
    assistantFirstChunkSentRef.current = false;
    setAssistantStatus('active');

    let sessionId: number | null = null;
    let mediaStream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    let processor: ScriptProcessorNode | null = null;
    let started = false;
    try {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
      } catch (micError) {
        const isPermissionDenied =
          micError instanceof DOMException &&
          (micError.name === 'NotAllowedError' || micError.name === 'PermissionDeniedError');
        throw new Error(
          isPermissionDenied
            ? microphonePermissionHelp(navigator.platform)
            : `Microphone unavailable: ${(micError as Error).message}`,
          { cause: micError }
        );
      }
      if (assistantSessionTokenRef.current !== sessionToken) {
        return;
      }

      audioContext = new AudioContext();
      await audioContext.resume();
      if (assistantSessionTokenRef.current !== sessionToken) {
        return;
      }
      if (audioContext.state !== 'running') {
        throw new Error('Microphone audio context could not start.');
      }
      const inputSampleRate = audioContext.sampleRate;
      const source = audioContext.createMediaStreamSource(mediaStream);
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      processor = audioContext.createScriptProcessor(4096, 1, 1);

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      processor.onaudioprocess = (event) => {
        if (
          assistantSessionTokenRef.current !== sessionToken ||
          !assistantActiveRef.current ||
          assistantVoiceSessionIdRef.current === null
        ) {
          return;
        }

        // eslint-disable-next-line @typescript-eslint/no-deprecated
        const input = event.inputBuffer.getChannelData(0);
        const downsampled = downsampleTo8kMono(input, inputSampleRate);
        if (downsampled.length === 0) {
          return;
        }

        const previous = assistantAudioBufferRef.current;
        const merged = new Uint8Array(previous.length + downsampled.length);
        merged.set(previous);
        merged.set(downsampled, previous.length);
        assistantAudioBufferRef.current = merged;

        while (
          assistantAudioBufferRef.current.length >=
          (assistantFirstChunkSentRef.current
            ? ASSISTANT_VOICE_STREAM_CHUNK_BYTES
            : ASSISTANT_VOICE_INITIAL_CHUNK_BYTES)
        ) {
          const nextChunkSize = assistantFirstChunkSentRef.current
            ? ASSISTANT_VOICE_STREAM_CHUNK_BYTES
            : ASSISTANT_VOICE_INITIAL_CHUNK_BYTES;
          const chunk = assistantAudioBufferRef.current.subarray(0, nextChunkSize);
          assistantAudioBufferRef.current = assistantAudioBufferRef.current.subarray(nextChunkSize);
          const activeSessionId = assistantVoiceSessionIdRef.current;
          const payload = new Uint8Array(chunk);

          assistantChunkQueueRef.current = assistantChunkQueueRef.current.then(async () => {
            await getDesktopApi().sendAssistantVoiceChunk(activeSessionId, toBase64(payload));
            if (assistantSessionTokenRef.current === sessionToken) {
              assistantChunkCountRef.current += 1;
              assistantFirstChunkSentRef.current = true;
            }
          });
          void assistantChunkQueueRef.current.catch((error: unknown) => {
            if (assistantSessionTokenRef.current === sessionToken && assistantActiveRef.current) {
              void stopAssistantSession(error);
            }
          });
        }
      };

      source.connect(processor);
      processor.connect(audioContext.destination);
      sessionId = await getDesktopApi().startAssistantVoice();
      if (assistantSessionTokenRef.current !== sessionToken) {
        return;
      }

      assistantVoiceSessionIdRef.current = sessionId;
      assistantMediaStreamRef.current = mediaStream;
      assistantAudioContextRef.current = audioContext;
      assistantProcessorRef.current = processor;
      started = true;
    } catch (error) {
      if (assistantSessionTokenRef.current === sessionToken) {
        assistantActiveRef.current = false;
        setAssistantStatus('error');
        setBootstrap((current) => ({
          ...current,
          deviceState: {
            ...current.deviceState,
            status: 'error',
            message: (error as Error).message,
          },
        }));
      }
    } finally {
      try {
        if (!started) {
          try {
            if (processor) {
              // eslint-disable-next-line @typescript-eslint/no-deprecated
              processor.onaudioprocess = null;
              processor.disconnect();
            }
          } finally {
            if (mediaStream) {
              for (const track of mediaStream.getTracks()) {
                track.stop();
              }
            }
            try {
              if (sessionId !== null) {
                await getDesktopApi()
                  .stopAssistantVoice(sessionId)
                  .catch(() => undefined);
              }
            } finally {
              if (audioContext && audioContext.state !== 'closed') {
                await audioContext.close().catch(() => undefined);
              }
            }
          }
        }
      } finally {
        // A cancelled start still owns its resources until this cleanup finishes.
        assistantStartingRef.current = false;
      }
    }
  }

  useEffect(() => {
    if (
      !bridgeReady ||
      !isConnected ||
      currentView !== 'remote' ||
      !supportsAssistantVoice(capabilities) ||
      assistantActiveRef.current
    ) {
      return;
    }

    const intervalId = window.setInterval(() => {
      if (assistantActiveRef.current) {
        return;
      }

      const sessionToken = assistantSessionTokenRef.current;
      void getDesktopApi()
        .hasPendingAssistantVoiceSession()
        .then((pending) => {
          if (
            pending &&
            assistantSessionTokenRef.current === sessionToken &&
            !assistantActiveRef.current
          ) {
            void startAssistantSession();
          }
        })
        .catch(() => {
          // Ignore polling failures and retry on next interval.
        });
    }, 300);

    return () => {
      window.clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridgeReady, isConnected, currentView, capabilities.assistantVoice]);

  useEffect(() => {
    if (
      !bridgeReady ||
      !isConnected ||
      currentView !== 'remote' ||
      !supportsAssistantVoice(capabilities)
    ) {
      return;
    }

    const intervalId = window.setInterval(() => {
      if (!assistantActiveRef.current || assistantStartingRef.current) {
        return;
      }

      const sessionToken = assistantSessionTokenRef.current;
      void getDesktopApi()
        .hasPendingAssistantVoiceSession()
        .then((pending) => {
          if (
            !pending &&
            assistantSessionTokenRef.current === sessionToken &&
            assistantActiveRef.current &&
            !assistantStartingRef.current
          ) {
            void stopAssistantSession();
          }
        })
        .catch(() => {
          // Ignore polling failures and retry on next interval.
        });
    }, 300);

    return () => {
      window.clearInterval(intervalId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridgeReady, isConnected, currentView, capabilities.assistantVoice]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (settingsOpen || !bridgeReady || !isConnected || currentView !== 'remote') {
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }

      if (isEditableTarget(event.target)) {
        return;
      }

      if (event.key === 'Enter' && assistantActiveRef.current) {
        event.preventDefault();
        void stopAssistantSession();
        return;
      }

      if ((event.key === 'Escape' || event.key === 'Esc') && assistantActiveRef.current) {
        event.preventDefault();
        void stopAssistantSession();
        return;
      }

      if (event.key === 'g' || event.key === 'G') {
        if (voiceDisabled) return;
        event.preventDefault();

        if (
          event.repeat ||
          assistantLongPressTimerRef.current !== null ||
          assistantActiveRef.current
        ) {
          return;
        }

        void startAssistantSession();
        return;
      }

      if (event.key === 'v' || event.key === 'V') {
        if (voiceDisabled) return;
        event.preventDefault();
        if (event.repeat) {
          return;
        }

        if (assistantActiveRef.current || assistantStartingRef.current) {
          void stopAssistantSession();
        } else {
          void startAssistantSession();
        }
        return;
      }

      const command = KEYBOARD_COMMAND_MAP[event.key];
      if (!command || command === 'home' || commandDisabled(command)) {
        return;
      }

      event.preventDefault();
      handleCommand(command, 'keyboard');
    }

    function onKeyUp(event: KeyboardEvent) {
      if (event.key !== 'g' && event.key !== 'G') {
        return;
      }

      if (isEditableTarget(event.target)) {
        return;
      }

      event.preventDefault();
      void stopAssistantSession();
    }

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      clearAssistantLongPressTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsOpen, bridgeReady, isConnected, currentView, remoteDisabled, capabilities]);

  useEffect(() => {
    // Refreshing capability data also rebinds keyboard handlers. Only a change
    // in voice availability or the owning device should cancel capture.
    return () => {
      clearAssistantLongPressTimer();
      void stopAssistantSession();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    settingsOpen,
    bridgeReady,
    isConnected,
    currentView,
    voiceDisabled,
    bootstrap.deviceState.activeDeviceId,
  ]);

  async function saveDiscoveredDevice(device: DiscoveredDevice): Promise<SavedDevice> {
    const devices = await getDesktopApi().saveDevice({
      name: device.name,
      host: device.host,
      platform: device.platform,
      providerData: device.providerData,
      adbPort: device.adbPort ?? initialDraft.adbPort,
      pairingPort: device.pairingPort,
      macAddress: device.macAddress,
      castDeviceId: device.castDeviceId,
      networkHostName: device.networkHostName,
      deviceFingerprint: device.deviceFingerprint,
    });
    const savedDevice = devices.find((item: SavedDevice) =>
      findDiscoveredForSavedPure(item, [device])
    );

    if (!savedDevice) {
      throw new Error('Saved device could not be resolved after saving.');
    }

    setBootstrap((current) => ({
      ...current,
      devices,
      deviceState: {
        ...current.deviceState,
        status: 'idle',
        message: `Saved ${device.name}.`,
      },
    }));
    setPairingDeviceId(savedDevice.id);
    setSelectedDeviceKey(`saved:${savedDevice.id}`);
    return savedDevice;
  }

  async function startPairingFlow(deviceId: string) {
    const deviceState = await getDesktopApi().startPairing(deviceId);
    setBootstrap((current) => ({ ...current, deviceState }));
    setPairingDeviceId(deviceId);
    setPairingReady(true);
    setDevicePickerOpen(false);
  }

  async function handleSelectSavedDevice(deviceId: string) {
    setTextInputOpen(false);
    setPairCode('');
    setPairingReady(false);
    setDevicePickerOpen(false);
    setSelectedDeviceKey(`saved:${deviceId}`);
    setPairingDeviceId(deviceId);

    if (bootstrap.deviceState.activeDeviceId === deviceId && isConnected) {
      return;
    }

    await handleConnect(deviceId);
  }

  async function handleSelectDiscoveredDevice(device: DiscoveredDevice) {
    setTextInputOpen(false);
    setPairCode('');
    setPairingReady(false);
    setDevicePickerOpen(true);
    setBusy(true);
    try {
      const savedDevice = await saveDiscoveredDevice(device);
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          ...current.deviceState,
          status: 'connecting',
          message: `Requesting pairing code from ${savedDevice.name}...`,
        },
      }));
      await startPairingFlow(savedDevice.id);
    } catch (error) {
      setPairingReady(false);
      setDevicePickerOpen(true);
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          status: 'error',
          message: (error as Error).message,
        },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handlePair() {
    if (!selectedPairedDeviceId || !pairCodeComplete || busy || !bridgeReady) {
      return;
    }

    const device = bootstrap.devices.find((item) => item.id === selectedPairedDeviceId);
    if (!device) {
      return;
    }

    setBusy(true);
    try {
      const nextBootstrap = await submitPairCode(getDesktopApi(), {
        deviceId: device.id,
        host: device.host,
        code: pairCode,
        macAddress: device.macAddress,
      });
      setBootstrap(nextBootstrap);
      setCapabilities(await getDesktopApi().capabilities());
      if (nextBootstrap.deviceState.pairing) {
        setPairingReady(true);
        pairCodeInputRef.current?.focus();
        return;
      }
      setPairingReady(false);
      setDevicePickerOpen(false);
      setSelectedDeviceKey(`saved:${device.id}`);

      const connectingDeviceState = await getDesktopApi().connect(device.id);
      await applyDeviceState(connectingDeviceState);
    } catch (error) {
      const message = (error as Error).message;
      let restartPairing = shouldRestartPairingFlow(message);
      try {
        const nextBootstrap = await getDesktopApi().bootstrap();
        setBootstrap(nextBootstrap);
        restartPairing = !nextBootstrap.deviceState.pairing;
        setPairingReady(Boolean(nextBootstrap.deviceState.pairing));
      } catch {
        // Preserve the submission error when recovery cannot reach the bridge.
      }
      if (restartPairing) {
        setPairCode('');
        setPairingReady(false);
        setDevicePickerOpen(true);
      }

      setBootstrap((current) => ({
        ...current,
        deviceState: {
          ...current.deviceState,
          status: 'error',
          message,
        },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handleConnect(deviceId: string) {
    setBusy(true);
    try {
      const deviceState = await getDesktopApi().connect(deviceId);
      await applyDeviceState(deviceState);
    } catch (error) {
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          status: 'error',
          activeDeviceId: deviceId,
          message: (error as Error).message,
        },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    setBusy(true);
    try {
      const deviceState = await getDesktopApi().disconnect();
      await applyDeviceState(deviceState);
      setTextInputOpen(false);
    } catch (error) {
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          ...current.deviceState,
          status: 'error',
          message: (error as Error).message,
        },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handleSendText() {
    if (!textInput.trim() || remoteDisabled || !capabilities.textInput) {
      return;
    }

    setBusy(true);
    try {
      await getDesktopApi().sendText(textInput);
      setTextInput('');
      setTextInputOpen(false);
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          ...current.deviceState,
          message: 'Text sent.',
        },
      }));
    } catch (error) {
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          ...current.deviceState,
          status: 'error',
          message: (error as Error).message,
        },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(deviceId: string) {
    setBusy(true);
    try {
      const devices = await getDesktopApi().removeDevice(deviceId);
      setBootstrap((current) => ({
        ...current,
        devices,
        deviceState: {
          ...current.deviceState,
          message: 'Device removed.',
        },
      }));
      setPairingDeviceId((current) => (current === deviceId ? '' : current));
      setPairingReady(false);
      setTextInputOpen(false);
      setDevicePickerOpen(true);
      setSelectedDeviceKey((current) => (current === `saved:${deviceId}` ? '' : current));
    } finally {
      setBusy(false);
    }
  }

  async function handleResetState() {
    const confirmed = window.confirm(
      'Reset the app and remove all saved devices and pairing certificates?'
    );
    if (!confirmed) {
      return;
    }

    setBusy(true);
    try {
      const deviceState = await getDesktopApi().resetState();
      setBootstrap({
        devices: [],
        deviceState,
      });
      setDiscoveredDevices([]);
      setSelectedDeviceKey('');
      setPairCode('');
      setPairingDeviceId('');
      setPairingReady(false);
      setTextInput('');
      setTextInputOpen(false);
      setDevicePickerOpen(true);
    } catch (error) {
      setBootstrap((current) => ({
        ...current,
        deviceState: {
          status: 'error',
          message: (error as Error).message,
        },
      }));
    } finally {
      setBusy(false);
    }
  }

  async function handleInstallUpdate() {
    try {
      const nextStatus = await getDesktopApi().installAvailableUpdate();
      setUpdaterStatus(nextStatus);
    } catch (error) {
      setUpdaterStatus((current) => ({
        ...current,
        inProgress: false,
        stage: 'failed',
        message: (error as Error).message,
      }));
    }
  }

  async function handleRollbackUpdate() {
    try {
      const nextStatus = await getDesktopApi().rollbackToPreviousVersion();
      setUpdaterStatus(nextStatus);
    } catch (error) {
      setUpdaterStatus((current) => ({
        ...current,
        inProgress: false,
        stage: 'failed',
        message: (error as Error).message,
      }));
    }
  }

  async function openDevicePicker() {
    if (pairingReady) {
      setBusy(true);
      try {
        await applyDeviceState(await getDesktopApi().disconnect());
      } catch (error) {
        setBootstrap((current) => ({
          ...current,
          deviceState: {
            ...current.deviceState,
            status: 'error',
            message: (error as Error).message,
          },
        }));
        return;
      } finally {
        setBusy(false);
      }
    }
    setTextInputOpen(false);
    setPairingReady(false);
    setPairCode('');
    setDevicePickerOpen(true);
  }

  function renderStatusLabel(savedDevice: SavedDevice, discoveredDevice?: DiscoveredDevice) {
    if (bootstrap.deviceState.activeDeviceId === savedDevice.id && isConnected) {
      return 'Connected';
    }

    if (discoveredDevice) {
      return 'Available';
    }

    return 'Offline';
  }

  function renderUpdaterPanel(inSettings = false) {
    const isDismissed =
      !inSettings &&
      updaterStatus.latestVersion &&
      dismissedUpdateVersion === updaterStatus.latestVersion;

    if (updaterStatus.updateInstallable && !isDismissed) {
      if (!inSettings) {
        return (
          <div className="ui-update-offer">
            <button
              className="ui-update-check"
              disabled={bridgeDisabled || updaterStatus.inProgress}
              onClick={() => {
                void handleInstallUpdate();
              }}
            >
              {updaterStatus.inProgress ? (
                <>
                  Updating
                  {updaterStatus.progressPercent !== undefined
                    ? ` ${String(updaterStatus.progressPercent)}%`
                    : '…'}
                </>
              ) : (
                <>
                  {isMacDesktop(navigator.platform) ? 'Update' : 'Download update'}{' '}
                  {updaterStatus.currentVersion} → {updaterStatus.latestVersion}
                </>
              )}
            </button>
            <button
              className="ui-update-close"
              disabled={updaterStatus.inProgress}
              onClick={() => {
                setDismissedUpdateVersion(updaterStatus.latestVersion ?? null);
              }}
              aria-label="Close update panel"
            >
              ✕
            </button>
          </div>
        );
      }

      return (
        <section className="ui-settings-update-available">
          <p className="ui-settings-copy">{updaterStatus.latestVersion} available</p>
          {!isMacDesktop(navigator.platform) ? (
            <p className="ui-settings-copy">
              Download the installer and quit the app before installing. Devices and preferences are
              retained; automatic installation and rollback are unavailable.
            </p>
          ) : null}
          <button
            className="ui-settings-button"
            disabled={bridgeDisabled || updaterStatus.inProgress}
            onClick={() => {
              void handleInstallUpdate();
            }}
          >
            {updaterStatus.inProgress
              ? 'Updating…'
              : isMacDesktop(navigator.platform)
                ? 'Update'
                : 'Download update'}
          </button>
          {updaterStatus.inProgress ? (
            <div className="mt-2 w-full">
              <div className="ui-update-progress-track">
                <div
                  className="ui-update-progress-fill"
                  style={{ width: `${String(updaterStatus.progressPercent ?? 12)}%` }}
                />
              </div>
              <p className="ui-update-meta">
                {updaterStatus.progressPercent !== undefined
                  ? `${String(updaterStatus.progressPercent)}%`
                  : 'Updating'}
                {updaterStatus.etaSeconds !== undefined
                  ? ` • ETA ~${String(updaterStatus.etaSeconds)}s`
                  : ''}
              </p>
            </div>
          ) : null}
        </section>
      );
    }

    if (!inSettings) return null;

    if (updaterStatus.inProgress || updaterStatus.stage === 'checking') {
      return <div className="ui-update-check">{updaterStatus.message}</div>;
    }

    return null;
  }

  function renderRollbackPanel() {
    if (updaterStatus.inProgress || updaterStatus.stage === 'checking') return null;

    const rollbackVersion = updaterStatus.rollbackVersion ?? null;
    const isRollbackDismissed =
      !!rollbackVersion &&
      (dismissedRollbackVersion === rollbackVersion ||
        suppressedRollbackVersion === rollbackVersion);

    if (updaterStatus.rollbackAvailable && rollbackVersion && !isRollbackDismissed) {
      return (
        <section className="ui-update-panel">
          <div className="ui-update-head">
            <span className="ui-card-title ui-update-title-centered">Rollback Available</span>
            <button
              className="ui-update-close"
              onClick={() => {
                setDismissedRollbackVersion(rollbackVersion);
              }}
              aria-label="Close rollback panel"
            >
              ✕
            </button>
          </div>
          <p className="ui-copy ui-update-copy">Restore previous version {rollbackVersion}</p>
          <button
            className="ui-update-action"
            disabled={bridgeDisabled}
            onClick={() => {
              void handleRollbackUpdate();
            }}
          >
            Rollback to v{rollbackVersion}
          </button>
          <button
            type="button"
            className="ui-update-secondary"
            onClick={() => {
              setSuppressedRollbackVersion(rollbackVersion);
              setDismissedRollbackVersion(rollbackVersion);
              try {
                window.localStorage.setItem(
                  'gtv-remote.suppressedRollbackVersion',
                  rollbackVersion
                );
              } catch {
                // Ignore storage failures (e.g. private mode); session dismissal still applies.
              }
            }}
          >
            Don’t show again
          </button>
        </section>
      );
    }

    return null;
  }

  function renderUpdateCheck() {
    return (
      <>
        <button
          className="ui-settings-button"
          aria-label="Check for Updates"
          disabled={bridgeDisabled || updaterStatus.inProgress}
          onClick={() => {
            void getDesktopApi()
              .checkForUpdates()
              .then((nextStatus) => {
                setUpdaterStatus(nextStatus);
                if (!nextStatus.updateInstallable) {
                  setUpdaterToast(nextStatus.message || 'No updates available.');
                  window.setTimeout(() => {
                    setUpdaterToast((current) =>
                      current === (nextStatus.message || 'No updates available.') ? null : current
                    );
                  }, 2600);
                }
              })
              .catch((error: unknown) => {
                const message = (error as Error).message || 'Update check failed.';
                setUpdaterStatus((current) => ({
                  ...current,
                  inProgress: false,
                  stage: 'failed',
                  message,
                }));
                setUpdaterToast(message);
                window.setTimeout(() => {
                  setUpdaterToast((current) => (current === message ? null : current));
                }, 2600);
              });
          }}
        >
          Check now
        </button>
        {updaterToast ? <div className="ui-update-toast">{updaterToast}</div> : null}
      </>
    );
  }

  const updaterPanel = renderUpdaterPanel();

  return (
    <main className="ui-shell">
      <section className="ui-frame">
        {settingsOpen ? (
          <Preferences
            onClose={() => {
              setSettingsOpen(false);
              window.requestAnimationFrame(() => {
                settingsButtonRef.current?.focus();
              });
            }}
          >
            <section className="ui-settings-group" aria-labelledby="updates-heading">
              <h3 id="updates-heading" className="ui-settings-section-label">
                Software updates
              </h3>
              <div className="ui-settings-card">
                <div className="ui-settings-action-row">
                  <p className="ui-settings-copy">Version {updaterStatus.currentVersion}</p>
                  {renderUpdateCheck()}
                </div>
                {renderUpdaterPanel(true)}
                {renderRollbackPanel()}
              </div>
            </section>
            <section className="ui-settings-group" aria-labelledby="reset-heading">
              <h3 id="reset-heading" className="ui-settings-section-label">
                Device data
              </h3>
              <div className="ui-settings-card">
                <div className="ui-settings-action-row">
                  <p className="ui-settings-copy">Clear app data.</p>
                  <button
                    className="ui-settings-button ui-settings-button-danger"
                    aria-label="Clear app state"
                    disabled={bridgeDisabled}
                    onClick={() => {
                      void handleResetState();
                    }}
                  >
                    Clear
                  </button>
                </div>
                {bootstrap.deviceState.status === 'error' ? (
                  <p role="alert" className="ui-settings-message ui-settings-error">
                    {bootstrap.deviceState.message}
                  </p>
                ) : null}
              </div>
            </section>
          </Preferences>
        ) : (
          <>
            <header className={frameHeaderClassName}>
              {currentView === 'pairing' ? (
                <>
                  <div className="text-xs font-extrabold uppercase tracking-widest text-on-surface">
                    {platformLabel(pairingDevice?.platform)}
                  </div>
                  <div className="flex items-center ui-dragless">
                    <Icon name="devices" className="h-[1.15rem] w-[1.15rem] text-primary-strong" />
                  </div>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="ui-icon-button ui-dragless"
                    aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                    title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                    onClick={() => {
                      setTheme((current) => (current === 'dark' ? 'light' : 'dark'));
                    }}
                  >
                    <Icon name={theme === 'dark' ? 'sun' : 'moon'} className="h-5 w-5" />
                  </button>
                  <div className="ui-header-status ui-dragless">
                    {currentView === 'remote' ? (
                      <div
                        className={classes(
                          'ui-status-pill',
                          isConnected ? 'ui-status-pill-connected' : 'ui-status-pill-error'
                        )}
                        role="status"
                        aria-label={remoteStatusLabel}
                        title={remoteStatusLabel}
                      >
                        <span className="ui-pill-text">
                          {currentRemoteDeviceName ?? 'Choose Device'}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </>
              )}
              <button
                ref={settingsButtonRef}
                type="button"
                aria-label="Settings"
                title="Settings"
                className="ui-icon-button ui-header-settings-action ui-dragless"
                onClick={() => {
                  setSettingsOpen(true);
                }}
              >
                <Icon name="settings" className="h-5 w-5" />
              </button>
            </header>

            {currentView === 'devices' ? (
              <div className="ui-device-picker">
                <div className="ui-devices-content">
                  <section className="ui-section">
                    <div className="ui-section-row">
                      <h2 className="ui-section-heading">Known Devices</h2>
                    </div>
                    <div className="ui-list ui-device-list ui-known-list">
                      {pairedNetworkDevices.length === 0 ? (
                        <div className="ui-empty">No paired devices yet.</div>
                      ) : (
                        pairedNetworkDevices.map((option) => {
                          const status = renderStatusLabel(
                            option.savedDevice,
                            option.discoveredDevice
                          );
                          const displayName =
                            option.discoveredDevice?.name ?? option.savedDevice.name;
                          const isActive =
                            bootstrap.deviceState.activeDeviceId === option.savedDevice.id;

                          return (
                            <button
                              key={option.key}
                              className={classes('ui-card', isActive && 'ui-card-active')}
                              disabled={bridgeDisabled}
                              onClick={() => {
                                void handleSelectSavedDevice(option.savedDevice.id);
                              }}
                            >
                              <div className="ui-card-row">
                                <div
                                  className={classes('ui-avatar', isActive && 'ui-avatar-active')}
                                >
                                  <Icon
                                    name={resolveProviderIcon(
                                      option.savedDevice.platform,
                                      bootstrap.providers
                                    )}
                                    className="h-6 w-7"
                                  />
                                </div>
                                <div className="ui-card-copy">
                                  <span className="ui-card-title" title={displayName}>
                                    {displayName}
                                  </span>
                                  <span className="ui-card-meta">
                                    {platformLabel(option.savedDevice.platform)}
                                  </span>
                                </div>
                                <span
                                  className={classes(
                                    'ui-badge',
                                    isActive &&
                                      (isConnected ? 'ui-badge-connected' : 'ui-badge-active')
                                  )}
                                >
                                  <span className="ui-pill-text">{status}</span>
                                </span>
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </section>

                  <section className="ui-section">
                    <div className="ui-section-row">
                      <h2 className="ui-section-heading">New Devices Found</h2>
                      <button
                        className="ui-icon-button"
                        disabled={bridgeDisabled || scanning}
                        onClick={() => {
                          void appHandleScanDevices(false);
                        }}
                      >
                        <Icon
                          name="refresh"
                          className={`h-5 w-5 ${scanning ? 'animate-spin' : ''}`}
                        />{' '}
                      </button>
                    </div>
                    <div className="ui-list ui-device-list ui-discovered-list">
                      {unpairedNetworkDevices.length === 0 ? (
                        <div className="ui-empty ui-empty-recessed">
                          No new devices detected right now.
                        </div>
                      ) : (
                        unpairedNetworkDevices.map((device) => (
                          <button
                            key={device.id}
                            className="ui-found-row"
                            disabled={bridgeDisabled}
                            onClick={() => {
                              void handleSelectDiscoveredDevice(device);
                            }}
                          >
                            <div className="ui-found-content">
                              <div className="ui-found-main">
                                <div className="ui-found-icon">
                                  <Icon
                                    name={resolveProviderIcon(device.platform, bootstrap.providers)}
                                    className="h-6 w-7"
                                  />
                                </div>
                                <div className="ui-card-copy">
                                  <span
                                    className="ui-found-title block text-sm font-bold text-on-surface"
                                    title={device.name}
                                  >
                                    {device.name}
                                  </span>
                                  <span className="block text-[10px] font-medium text-on-surface-variant">
                                    {platformLabel(device.platform)}
                                  </span>
                                </div>
                              </div>
                              <div className="ui-found-add">
                                <Icon name="plus" className="h-4 w-4" />
                              </div>
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  </section>
                </div>

                <div className="ui-devices-footer">
                  <div className="ui-help">
                    <button
                      className="ui-help-chip"
                      disabled={bridgeDisabled || scanning}
                      onClick={() => {
                        void appHandleScanDevices(false);
                      }}
                    >
                      Don&apos;t see your device?
                    </button>
                  </div>
                  {updaterPanel}
                </div>

                {bootstrap.deviceState.status === 'error' ||
                bootstrap.deviceState.status === 'connecting' ||
                !bridgeReady ? (
                  <div
                    className={classes(
                      'ui-alert',
                      bootstrap.deviceState.status === 'connecting' && 'ui-alert-connecting'
                    )}
                  >
                    {!bridgeReady
                      ? 'Electron bridge not ready yet.'
                      : bootstrap.deviceState.message}
                  </div>
                ) : null}
              </div>
            ) : null}

            {currentView === 'pairing' ? (
              <div className="ui-pair-screen">
                <div className="ui-pair-icon">
                  <Icon name={pairingIcon} className="h-8 w-8 text-primary" />
                </div>
                <h1 className="mb-2 text-3xl font-bold tracking-tight text-on-surface">
                  Enter Code
                </h1>
                <p className="mb-12 text-sm text-on-surface-variant">{pairingStep.instructions}</p>

                <button
                  className="ui-code-row"
                  disabled={busy}
                  onClick={() => pairCodeInputRef.current?.focus()}
                >
                  {Array.from({ length: pairingStep.codeLength }, (_, index) => {
                    const char = pairCode[index];
                    const filled = Boolean(char);

                    return (
                      <span
                        key={index}
                        className={classes('ui-code-slot', filled && 'ui-code-slot-filled')}
                      >
                        {char ?? '_'}
                      </span>
                    );
                  })}
                </button>
                <input
                  ref={pairCodeInputRef}
                  className="sr-only-input"
                  value={pairCode}
                  onChange={(event) => {
                    setPairCode(sanitizePairCode(event.target.value, pairingStep));
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && pairCodeComplete && !busy) {
                      void handlePair();
                    }
                  }}
                  maxLength={pairingStep.codeLength}
                  aria-label="Pairing code"
                  inputMode={pairingStep.inputPattern === '[0-9]' ? 'numeric' : 'text'}
                  autoComplete="one-time-code"
                />

                <div className="ui-action-stack">
                  <button
                    className="ui-primary-button"
                    disabled={busy || !bridgeReady || !pairCodeComplete || !selectedPairedDeviceId}
                    onClick={() => {
                      void handlePair();
                    }}
                  >
                    <span>Continue</span>
                    <Icon name="cast" className="h-5 w-5" />
                  </button>
                  <button
                    className="ui-secondary-button"
                    disabled={busy}
                    onClick={() => {
                      void openDevicePicker();
                    }}
                  >
                    Cancel
                  </button>
                </div>
                {bootstrap.deviceState.status === 'error' ? (
                  <div className="ui-alert mt-4 w-full">{bootstrap.deviceState.message}</div>
                ) : null}
              </div>
            ) : null}

            {currentView === 'remote' ? (
              <div className="ui-remote-screen">
                {bootstrap.deviceState.status === 'error' ? (
                  <div className="ui-alert mx-6 mb-3 mt-0">{bootstrap.deviceState.message}</div>
                ) : null}

                <section className="ui-dpad-wrap">
                  <div className="ui-dpad">
                    <button
                      className="ui-dpad-edge ui-dpad-up"
                      disabled={commandDisabled('up')}
                      onClick={() => {
                        handleCommand('up');
                      }}
                    >
                      <Icon name="up" className="h-7 w-7" />
                    </button>
                    <button
                      className="ui-dpad-edge ui-dpad-down"
                      disabled={commandDisabled('down')}
                      onClick={() => {
                        handleCommand('down');
                      }}
                    >
                      <Icon name="down" className="h-7 w-7" />
                    </button>
                    <button
                      className="ui-dpad-edge ui-dpad-left"
                      disabled={commandDisabled('left')}
                      onClick={() => {
                        handleCommand('left');
                      }}
                    >
                      <Icon name="left" className="h-7 w-7" />
                    </button>
                    <button
                      className="ui-dpad-edge ui-dpad-right"
                      disabled={commandDisabled('right')}
                      onClick={() => {
                        handleCommand('right');
                      }}
                    >
                      <Icon name="right" className="h-7 w-7" />
                    </button>
                    <button
                      className="ui-dpad-center"
                      disabled={commandDisabled('select')}
                      onClick={() => {
                        handleCommand('select');
                      }}
                    >
                      Select
                    </button>
                  </div>
                </section>

                <section className="ui-nav-well">
                  {assistantStatus === 'active' ? (
                    <div
                      className="ui-assistant-curve"
                      role="status"
                      aria-label="Assistant listening"
                    >
                      <span className="sr-only">Assistant listening</span>
                      <svg viewBox="0 0 360 104" preserveAspectRatio="none" aria-hidden="true">
                        <defs>
                          <linearGradient id="assistant-curve-tone">
                            <stop offset="0%" stopColor="#4285f4" />
                            <stop offset="25%" stopColor="#ea4335" />
                            <stop offset="50%" stopColor="#fbbc05" />
                            <stop offset="75%" stopColor="#34a853" />
                            <stop offset="100%" stopColor="#4285f4" />
                          </linearGradient>
                          <linearGradient id="assistant-curve-fade" x2="0%" y2="100%">
                            <stop offset="0%" stopColor="white" stopOpacity="0" />
                            <stop offset="70%" stopColor="white" stopOpacity=".65" />
                            <stop offset="100%" stopColor="white" />
                          </linearGradient>
                          <mask
                            id="assistant-curve-fade-mask"
                            maskUnits="userSpaceOnUse"
                            x="0"
                            y="0"
                            width="360"
                            height="104"
                          >
                            <rect width="360" height="104" fill="url(#assistant-curve-fade)" />
                          </mask>
                          <clipPath id="assistant-curve-above">
                            <path d="M0 0H360V104C360 77.5 338.5 56 312 56H48C21.5 56 0 77.5 0 104Z" />
                          </clipPath>
                          <filter
                            id="assistant-curve-soft"
                            x="-30%"
                            y="-100%"
                            width="160%"
                            height="300%"
                          >
                            <feGaussianBlur stdDeviation="10" />
                          </filter>
                        </defs>
                        <g
                          className="ui-assistant-glow"
                          clipPath="url(#assistant-curve-above)"
                          mask="url(#assistant-curve-fade-mask)"
                        >
                          <path
                            d="M0 104C0 77.5 21.5 56 48 56H312C338.5 56 360 77.5 360 104"
                            fill="none"
                            stroke="url(#assistant-curve-tone)"
                            strokeWidth="36"
                            filter="url(#assistant-curve-soft)"
                          />
                        </g>
                        <path
                          d="M0 104C0 77.5 21.5 56 48 56H312C338.5 56 360 77.5 360 104"
                          fill="none"
                          stroke="url(#assistant-curve-tone)"
                          strokeWidth="2"
                          opacity=".9"
                        />
                        <path
                          className="ui-assistant-highlight"
                          pathLength="1000"
                          d="M0 104C0 77.5 21.5 56 48 56H312C338.5 56 360 77.5 360 104"
                          fill="none"
                          stroke="url(#assistant-curve-tone)"
                          strokeWidth="3"
                        />
                      </svg>
                    </div>
                  ) : null}
                  <div className="ui-nav-grid">
                    <button
                      className="ui-nav-item"
                      disabled={commandDisabled('back')}
                      onClick={() => {
                        handleCommand('back');
                      }}
                    >
                      <span className="ui-nav-button">
                        <Icon name="back" className="h-6 w-6" />
                      </span>
                      <span className="ui-nav-label">Back</span>
                    </button>
                    <button
                      className="ui-nav-item"
                      disabled={commandDisabled('home')}
                      {...homePress}
                      title={
                        homeHoldSupported
                          ? 'Home (H). Hold for Control Center (about 1.5 seconds).'
                          : 'Home (H)'
                      }
                    >
                      <span className="ui-nav-button ui-nav-button-active">
                        <Icon name="home" className="h-7 w-7" />
                      </span>
                      <span className="ui-nav-label ui-nav-label-active">Home</span>
                    </button>
                    {capabilities.textInput ? (
                      <button
                        className="ui-nav-item"
                        disabled={remoteDisabled}
                        onClick={() => {
                          setTextInputOpen((current) => !current);
                        }}
                      >
                        <span className="ui-nav-button">
                          <Icon name="keyboard" className="h-6 w-6" />
                        </span>
                        <span className="ui-nav-label">Text</span>
                      </button>
                    ) : null}
                  </div>
                </section>

                {textInputOpen && capabilities.textInput ? (
                  <section className="ui-glass-sheet">
                    <div className="ui-section-row">
                      <h2 className="ui-section-heading">Text Input</h2>
                      <button
                        className="rounded-full px-4 py-2 text-sm text-on-surface-variant"
                        disabled={busy}
                        onClick={() => {
                          setTextInputOpen(false);
                        }}
                      >
                        Close
                      </button>
                    </div>
                    <p className="ui-copy">Open this when your TV is focused on a text field.</p>
                    <textarea
                      className="ui-textarea"
                      value={textInput}
                      onChange={(event) => {
                        setTextInput(event.target.value);
                      }}
                      placeholder="Type text to send to the TV"
                      rows={3}
                    />
                    <button
                      className="ui-primary-button"
                      disabled={remoteDisabled || !textInput.trim()}
                      onClick={() => {
                        void handleSendText();
                      }}
                    >
                      Send Text
                    </button>
                  </section>
                ) : null}

                <section className="ui-media-section">
                  <div className="ui-media-grid">
                    <div className="ui-media-column">
                      <button
                        className="ui-media-button ui-media-button-block"
                        disabled={commandDisabled('volume_up')}
                        onClick={() => {
                          handleCommand('volume_up');
                        }}
                      >
                        <Icon name="plus" className="h-5 w-5" />
                      </button>
                      <div className="ui-media-caption">
                        <Icon name="volumeUp" className="h-4 w-4 text-on-surface-variant" />
                        <span className="ui-media-caption-label">Vol</span>
                      </div>
                      <button
                        className="ui-media-button ui-media-button-block"
                        disabled={commandDisabled('volume_down')}
                        onClick={() => {
                          handleCommand('volume_down');
                        }}
                      >
                        <Icon name="minus" className="h-5 w-5" />
                      </button>
                    </div>

                    <div className="ui-media-stack">
                      <button
                        className="ui-media-button ui-media-primary"
                        disabled={commandDisabled('play_pause')}
                        onClick={() => {
                          handleCommand('play_pause');
                        }}
                      >
                        <Icon name="play" className="h-8 w-8" />
                      </button>
                      <div className="ui-media-subgrid">
                        <button
                          className={classes(
                            'ui-media-button',
                            assistantStatus === 'active' && 'ui-media-button-assistant-active'
                          )}
                          disabled={voiceDisabled}
                          aria-label={
                            supportsAssistantVoice(capabilities)
                              ? 'Voice assistant'
                              : 'Voice assistant unavailable on this device'
                          }
                          onClick={() => {
                            if (assistantActiveRef.current || assistantStartingRef.current) {
                              void stopAssistantSession();
                            } else {
                              void startAssistantSession();
                            }
                          }}
                        >
                          <Icon
                            name={resolveProviderIcon(
                              currentRemoteDevice?.platform,
                              bootstrap.providers
                            )}
                            className="h-10 w-10"
                          />
                        </button>
                        <button
                          className="ui-media-button ui-media-danger"
                          disabled={commandDisabled('power')}
                          onClick={() => {
                            handleCommand('power');
                          }}
                        >
                          <Icon name="power" className="h-5 w-5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </section>

                <footer className="ui-footer-bar">
                  <button
                    className="ui-footer-item"
                    disabled={busy}
                    onClick={() => {
                      void openDevicePicker();
                    }}
                  >
                    <Icon name="back" className="h-5 w-5" />
                    <span className="ui-footer-label">Devices</span>
                  </button>
                  <button
                    className="ui-footer-item"
                    disabled={bridgeDisabled}
                    onClick={() => {
                      void handleDisconnect();
                    }}
                  >
                    <Icon name="disconnect" className="h-5 w-5" />
                    <span className="ui-footer-label">Disconnect</span>
                  </button>
                  <button
                    className="ui-footer-item"
                    disabled={bridgeDisabled || !currentRemoteDevice}
                    onClick={() => {
                      if (currentRemoteDevice) {
                        void handleRemove(currentRemoteDevice.id);
                      }
                    }}
                  >
                    <Icon name="trash" className="h-5 w-5" />
                    <span className="ui-footer-label">Forget</span>
                  </button>
                </footer>
              </div>
            ) : null}
          </>
        )}
      </section>
    </main>
  );
}

export default App;
