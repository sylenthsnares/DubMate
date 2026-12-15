// app.js - High-Performance Studio Controller with Bulletproof Lifecycle, Non-Blocking Screening & Fast DSP
import { AudioEngine } from './audio_engine.js';
import { WaveformRenderer } from './waveform.js';
import { RoomSocket } from './room_socket.js';
import { initAllKnobs } from './knob.js';
import { showToast, announce, initModeDropdown, initTooltips, mixin, isDialogOpen, openDialog, setFieldError } from './ui_common.js';
import { initShortcutSheet } from './shortcuts.js';
import { AudioSetupMethods } from './studio/audio_setup.js';
import { ExportMethods } from './studio/export.js';
import { ScreeningMethods } from './studio/screening.js';
import { BoothMethods } from './studio/booth.js';
import { VoiceRackMethods } from './studio/voice_rack.js';
import { MicSyncMethods } from './studio/mic_sync.js';
import { MicCardMethods } from './studio/mic_card.js';
import { RoomCheckMethods } from './studio/room_check.js';
import { PackMethods } from './studio/packs.js';
import { SessionMethods } from './studio/sessions.js';
import { PackBuilderInstallMethods } from './studio/packbuilder_install.js';
import { TakesCardMethods } from './studio/takes_card.js';
import { UpdateNoticeMethods } from './studio/update_notice.js';
import { AboutMethods } from './studio/about.js';
import { LobbyMethods, isLoopbackOrigin, getHomeOrigin, captureHomeOriginParam, captureJoinHandoff, FIRST_ROOM_KEY } from './studio/lobby.js';
import { TAKE_STATE_VERSION, lineTakes } from './studio/takes.js';
import { IDENTITY_COLORS, normalizeColor, cleanName, colorName, renderColorPicker } from './identity.js';

// What the connection pill says. Casting and ready changes wait in the socket's
// queue; takes and voice changes go over HTTP and don't, hence the careful tip.
// Once it has given up, new changes are refused (send_failed), except where you
// are and whether you're ready, which are sent again whenever it gets back.
const CONNECTION_COPY = {
  lost: 'Lost the room. Reconnecting…',
  connecting: 'Connecting…',
  failed: "Can't reach the room. The host may have closed it.",
  disconnected: "Disconnected. You're no longer in the room.",
  overflow: "Some changes from the last minute didn't reach the room.",
  back: 'Back online',
  stale: 'DubMate was updated. Reload this page to keep going.',
  // Narrow windows show these instead, with the sentence in a tooltip.
  lostShort: 'Reconnecting…',
  failedShort: "Can't reach the room.",
  staleShort: 'DubMate was updated.',
  lostTip: "Casting and ready changes are sent when it's back. Wait for it before you record.",
  failedTip: "If Try again gets through, it sends what changed while it was reconnecting, and whether you're ready. Other changes made now aren't saved.",
};

// The room messages that change the premiere's In this dub list and timeline ticks (a join
// or a status update brings an actor's name and colour).
const PREMIERE_LINE_EVENTS = ['take_recorded', 'take_picked', 'take_deleted', 'role_assigned', 'user_joined',
  'user_status_updated'];

class DubMateApp {
  constructor() {
    // Before anything reads localStorage: a member's name and setup from their own DubMate.
    this.joinHandoff = captureJoinHandoff();
    this.audio = new AudioEngine();
    this.initAudioSetupState();
    this.socket = new RoomSocket();
    this.waveform = null;
    this.knobs = [];

    // App State
    this.user = this.loadUser();
    // Keep the id this origin now uses, so a reload stays the same member.
    if (this.joinHandoff) this.saveUser();
    this.packs = [];
    this.selectedPackId = null;
    this.packSearchQuery = '';
    this.roomState = null;
    this.currentLineIndex = 0;
    this.currentTakeBuffer = null;
    this.backingBuffer = null;
    this.backingBufferUrl = null;
    this.origBuffer = null;

    // Countdown & Recording Mutex
    // 'stopping' only while the recorder hands over the take; then it's idle again and the
    // take saves in the background (savingLines).
    this.recordState = 'idle'; // 'idle' | 'countdown' | 'recording' | 'stopping'
    this.recordingGuideVoice = false; // guide-voice checkbox as it was when the current take started
    this.countdownSessionId = 0;
    this.recordingTimeout = null;
    this.filterMyLinesOnly = true;

    // Screening & Premiere State
    this.screeningBuffers = new Map();
    // Picked takes' renders for the live premiere, keyed by take audio + resolved chain.
    this.screeningRenders = new Map();
    this.screeningLineLevels = [];
    this.isPreloadingScreening = false;
    this.isReadyForScreening = false;

    // Noise Reduction State
    this.applyNoiseReduction = localStorage.getItem('dubmate_noise_reduction') !== 'false';

    // Public registry status for the current room, refreshed while it publishes.
    this.roomShare = null;
    this.shareWatchTimer = null;

    this.initDOM();
    this.initEvents();
    this.initRouter();
    window.dubMateApp = this;
  }

  // Per-room state that must not leak from one room into the next. Called by
  // leaveRoom() and at the start of joinRoom().
  resetRoomSession() {
    this.flushPendingDelete();
    this.stopShareWatch();
    this.stopTakeVoice();
    this.roomShare = null;
    this.roomState = null;
    // The character the room cast you as on joining, for the lobby's one-time notice.
    this.autoCastNotice = null;
    this.currentLineIndex = 0;
    this.currentTakeBuffer = null;
    this.backingBuffer = null;
    this.backingBufferUrl = null;
    this.origBuffer = null;
    // Drop any line-audio load still in flight for the previous room.
    this.loadLineSeq = (this.loadLineSeq || 0) + 1;
    if (this.screeningBuffers) {
      this.screeningBuffers.clear();
    }
    if (this.screeningRenders) this.screeningRenders.clear();
    // Back to your own colour until the next room gives you one.
    this.updateUserUI();
  }

  // A first run has no name yet (Start and Join ask for it) and the first person colour.
  loadUser() {
    const user = {
      id: 'u_' + Math.random().toString(36).substring(2, 9),
      name: '',
      color: IDENTITY_COLORS[0].hex,
    };
    try {
      // A join handoff can leave a name and colour without an id; the defaults fill the gaps.
      const saved = JSON.parse(localStorage.getItem('dubmate_user') || 'null');
      if (saved && typeof saved === 'object') {
        const merged = { ...user, ...saved };
        // A colour from an older version becomes its new hue, saved back once.
        const color = normalizeColor(merged.color) || user.color;
        if (color !== merged.color) {
          merged.color = color;
          localStorage.setItem('dubmate_user', JSON.stringify(merged));
        }
        return merged;
      }
    } catch (e) { }
    return user;
  }

  saveUser() {
    localStorage.setItem('dubmate_user', JSON.stringify(this.user));
  }

  /** Start and Join need a name: true when there is one, else the landing asks for it inline. */
  requireName() {
    const name = cleanName(this.user.name);
    if (name) {
      if (name !== this.user.name) {
        this.user.name = name;
        this.saveUser();
        this.updateUserUI();
      }
      return true;
    }
    setFieldError(this.inputUserName, 'Type your name first');
    this.inputUserName?.focus();
    return false;
  }

  updateUserUI() {
    if (this.inputUserName && document.activeElement !== this.inputUserName) {
      this.inputUserName.value = this.user.name || '';
    }
    const name = (this.user.name || '').trim();
    if (this.headerUserName) {
      this.headerUserName.textContent = name || 'You';
    }
    // No name yet: a plain colour dot (a '?' would sit beside the header's ? shortcuts button).
    const initial = (Array.from(name)[0] || '').toUpperCase();
    if (this.headerUserAvatar) {
      this.headerUserAvatar.textContent = initial;
      // In a room, the colour the room gave you (yours may be taken there).
      this.headerUserAvatar.style.backgroundColor = this.roomState?.users?.[this.user.id]?.color || this.user.color;
    }
    if (this.headerUserPill) {
      this.headerUserPill.dataset.tip = this.roomState ? 'Your name and colour in this room' : 'Your name and colour';
    }
    if (this.youAvatar) {
      this.youAvatar.textContent = initial;
      this.youAvatar.style.background = this.user.color;
    }
    // Redrawn for the initial on your swatch, but never under a focused swatch.
    if (this.colorPalette && !this.colorPalette.contains(document.activeElement)) {
      renderColorPicker(this.colorPalette, {
        selected: this.user.color,
        label: 'Your colour',
        name: this.user.name,
        onChange: (hex) => {
          this.user.color = hex;
          this.saveUser();
          this.updateUserUI();
        },
      });
    }
  }

  /**
   * Your own user_joined: keeps the character the room cast you as for the lobby's
   * notice, and says once per room and colour when someone there holds your colour. Your
   * saved colour doesn't change; the room's shows while you're in it.
   */
  noteOwnJoin(payload) {
    if (!payload || payload.user_id !== this.user.id) return;
    if (payload.cast) this.autoCastNotice = payload.cast;
    const wanted = colorName(payload.wanted_color);
    const given = colorName(payload.color);
    // wanted_taken_by: someone else really holds the hue (a rejoin may just keep your room colour).
    if (wanted && given && wanted !== given && payload.wanted_taken_by) {
      const key = `dubmate_color_notice_${this.roomState?.room_id || ''}`;
      if (sessionStorage.getItem(key) !== payload.color) {
        sessionStorage.setItem(key, payload.color);
        this.showToast(`${wanted} is taken here, so you're ${given} in this room.`);
      }
    }
    this.updateUserUI();
  }

  initDOM() {
    // Views
    this.views = {
      landing: document.getElementById('view-landing'),
      lobby: document.getElementById('view-lobby'),
      booth: document.getElementById('view-booth'),
      screening: document.getElementById('view-screening'),
      left: document.getElementById('view-left'),
      join: document.getElementById('view-join'),
    };

    // Header & Studio Breadcrumbs
    this.headerRoomBadge = document.getElementById('header-room-badge');
    this.headerRoomCode = document.getElementById('header-room-code');
    this.headerUserPill = document.getElementById('header-user-pill');
    this.headerUserAvatar = document.getElementById('header-user-avatar');
    this.headerUserName = document.getElementById('header-user-name');
    this.btnLeaveRoom = document.getElementById('btn-leave-room');
    this.btnAudioSettings = document.getElementById('btn-audio-settings');
    // A remote member's export folder row is hidden: their renders are on the host's computer.
    if (this.btnAudioSettings && !this.isEngineLocal()) {
      this.btnAudioSettings.setAttribute('data-tip', 'Microphone and headphones');
    }
    this.audioSettingsAlertDot = document.getElementById('audio-settings-alert-dot');
    this.studioBreadcrumbs = document.getElementById('studio-breadcrumbs');
    this.navStepLobby = document.getElementById('nav-step-lobby');
    this.navStepBooth = document.getElementById('nav-step-booth');
    this.navStepScreening = document.getElementById('nav-step-screening');
    this.crumbPremiereLive = document.getElementById('crumb-premiere-live');

    // Cast Activity HUD Ribbon
    this.castActivityBar = document.getElementById('cast-activity-bar');
    this.castActivityList = document.getElementById('cast-activity-list');
    this.premiereStatusSummary = document.getElementById('premiere-status-summary');

    // Landing inputs
    this.inputUserName = document.getElementById('input-user-name');
    this.colorPalette = document.getElementById('color-palette');
    this.packGrid = document.getElementById('pack-grid');
    this.packCountBadge = document.getElementById('pack-count-badge');
    this.inputPackSearch = document.getElementById('input-pack-search');
    this.btnClearSearch = document.getElementById('btn-clear-search');
    this.btnRescanPacks = document.getElementById('btn-rescan-packs');
    this.btnImportPack = document.getElementById('btn-import-pack');
    this.inputPackZip = document.getElementById('input-pack-zip');
    this.packDropzone = document.getElementById('pack-dropzone');
    this.btnOpenPackFolder = document.getElementById('btn-open-pack-folder');
    this.modalPackConfig = document.getElementById('modal-pack-config');
    this.webInputPackPath = document.getElementById('web-input-pack-path');
    this.webConfigFeedback = document.getElementById('web-config-feedback');
    this.btnSavePackConfig = document.getElementById('btn-save-pack-config');
    this.btnClosePackConfig = document.getElementById('btn-close-pack-config');
    this.webConfigActiveCount = document.getElementById('web-config-active-count');
    this.btnCreateRoom = document.getElementById('btn-create-room');
    this.btnJoinRoom = document.getElementById('btn-join-room');
    this.inputRoomCode = document.getElementById('input-room-code');
    this.youAvatar = document.getElementById('you-avatar');
    this.heroBanner = document.querySelector('#view-landing .hero-banner');
    this.btnSceneMenu = document.getElementById('btn-scene-menu');
    this.sceneMenu = document.getElementById('scene-menu');

    // Lobby elements
    this.lobbyPackTitle = document.getElementById('lobby-pack-title');
    this.lobbyMeta = document.getElementById('lobby-meta');
    this.lobbyPresence = document.getElementById('lobby-presence');
    this.lobbyHereCount = document.getElementById('lobby-here-count');
    this.castingTbody = document.getElementById('casting-tbody');
    this.castingTitle = document.getElementById('casting-title');
    this.castingFreeNote = document.getElementById('casting-free-note');
    this.btnCastEvenly = document.getElementById('btn-cast-evenly');
    this.scenePreviewVideo = document.getElementById('scene-preview-video');
    this.btnPlayLine = document.getElementById('btn-play-line');
    this.btnStartSession = document.getElementById('btn-start-session');
    this.btnBackToBooth = document.getElementById('btn-back-to-booth');
    this.btnBackToPremiere = document.getElementById('btn-back-to-premiere');
    this.lobbyWaiting = document.getElementById('lobby-waiting');
    this.btnCopyInvite = document.getElementById('btn-copy-invite');
    this.btnGetScene = document.getElementById('btn-get-scene');

    // Stage / Booth elements
    this.stageVideo = document.getElementById('stage-video');
    this.stageVideo.muted = true; // Permanent mute prevents double-audio bleed
    this.stageVideo.volume = 0;

    this.videoOverlay = document.getElementById('video-overlay');
    this.overlayCountdown = document.getElementById('overlay-countdown');
    this.overlayStatusText = document.getElementById('overlay-status-text');
    this.recTally = document.getElementById('rec-tally');
    this.recTallyLeft = document.getElementById('rec-tally-left');
    this.boothLineIndicator = document.getElementById('booth-line-indicator');
    this.boothTimeBadge = document.getElementById('booth-time-badge');
    this.stageCaptionCard = document.getElementById('stage-caption-card');
    this.prompterResizeHandle = document.getElementById('prompter-resize-handle');
    this.stageCaptionChar = document.getElementById('stage-caption-char');
    this.stageCaptionText = document.getElementById('stage-caption-text');
    this.timelineChips = document.getElementById('timeline-chips');

    // Premiere & Filter Controls in Booth
    this.btnToggleReady = document.getElementById('btn-toggle-ready');
    this.labelReadyState = document.getElementById('label-ready-state');
    this.btnLaunchPremiere = document.getElementById('btn-launch-premiere');
    this.btnToggleFilterLines = document.getElementById('btn-toggle-filter-lines');

    // Monitoring & A/B Controls
    this.sliderBackingVol = document.getElementById('slider-backing-vol');
    this.valBackingVol = document.getElementById('val-backing-vol');
    this.checkMetronome = document.getElementById('check-metronome');
    this.checkGuideVoice = document.getElementById('check-guide-voice');

    // Audio & FX Controls
    this.btnRecordMain = document.getElementById('btn-record-main');
    this.recordIcon = document.getElementById('record-icon');
    this.recordEngineBadge = document.getElementById('record-engine-badge');
    this.recordStatusLabel = document.getElementById('record-status-label');
    this.recordStatusSub = document.getElementById('record-status-sub');
    this.micSyncHint = document.getElementById('mic-sync-hint');
    this.cardTakes = document.getElementById('card-takes');
    this.takesCardTitle = document.getElementById('takes-card-title');
    this.takesKeyHint = this.cardTakes?.querySelector('.takes-key-hint');
    this.takesEmpty = document.getElementById('takes-empty');
    this.takesList = document.getElementById('takes-list');
    this.takesHint = document.getElementById('takes-hint');
    this.btnPlayOrig = document.getElementById('btn-play-orig');
    this.btnPreviewTake = document.getElementById('btn-preview-take');
    this.labelPreviewTake = document.getElementById('label-preview-take');
    this.timingDragHint = document.querySelector('.timing-drag-hint');
    this.btnNudgeReset = document.querySelector('.btn-nudge-reset');
    this.sliderNudge = document.getElementById('slider-nudge');
    this.nudgeDisplay = document.getElementById('nudge-display');
    this.timingCaption = document.getElementById('timing-caption');
    this.btnOriginalSpeed = document.getElementById('btn-original-speed');
    // Level (the Voice panel's other controls: voice_rack.js initVoiceRackEvents)
    this.sliderGain = document.getElementById('slider-gain');
    this.valGain = document.getElementById('val-gain');

    // Studio Noise Reduction Elements
    this.checkNoiseReduction = document.getElementById('check-noise-reduction');

    // Audio Device Setup Panel Elements
    this.modalAudioSettings = document.getElementById('modal-audio-settings');
    this.btnCloseAudioSettings = document.getElementById('btn-close-audio-settings');
    this.audioSetupStatusPill = document.getElementById('audio-setup-status-pill');
    this.audioSetupTitle = document.getElementById('audio-setup-title');
    this.audioSetupSubtitle = document.getElementById('audio-setup-subtitle');
    this.audioIntroPrivacy = document.getElementById('audio-intro-privacy');
    this.audioGuestPrivacy = document.getElementById('audio-guest-privacy');
    this.audioIntroAsker = document.getElementById('audio-intro-asker');
    this.audioStepIntro = document.getElementById('audio-setup-step-intro');
    this.audioStepDenied = document.getElementById('audio-setup-step-denied');
    this.audioStepDevices = document.getElementById('audio-setup-step-devices');
    this.btnGrantMic = document.getElementById('btn-grant-mic');
    this.btnGrantMicText = document.getElementById('btn-grant-mic-text');
    this.btnSkipAudioSetup = document.getElementById('btn-skip-audio-setup');
    this.btnRetryMic = document.getElementById('btn-retry-mic');
    this.btnDismissAudioDenied = document.getElementById('btn-dismiss-audio-denied');
    this.audioDeniedHeading = document.getElementById('audio-denied-heading');
    this.audioDeniedDetail = document.getElementById('audio-denied-detail');
    this.audioRecovery = document.getElementById('audio-recovery');
    this.audioRecoverySteps = document.getElementById('audio-recovery-steps');
    this.audioRecoveryOs = document.getElementById('audio-recovery-os');
    this.audioRecoveryMore = document.getElementById('audio-recovery-more');
    this.audioRecoveryOthers = document.getElementById('audio-recovery-others');
    this.selectAudioInput = document.getElementById('select-audio-input');
    this.selectAudioOutput = document.getElementById('select-audio-output');
    this.audioInputNote = document.getElementById('audio-input-note');
    this.audioOutputNote = document.getElementById('audio-output-note');
    this.audioOutputRow = document.getElementById('audio-output-row');
    this.audioOutputUnsupported = document.getElementById('audio-output-unsupported');
    this.btnRefreshAudioDevices = document.getElementById('btn-refresh-audio-devices');
    this.btnAudioSettingsDone = document.getElementById('btn-audio-settings-done');
    this.levelMeterFill = document.getElementById('level-meter-fill');
    this.levelMeterPeakTick = document.getElementById('level-meter-peak-tick');
    this.levelMeterTrack = document.getElementById('level-meter-track');
    this.levelMeterLamp = document.getElementById('level-meter-lamp');
    this.levelMeterHint = document.getElementById('level-meter-hint');
    this.audioExportsRow = document.getElementById('audio-exports-row');
    this.inputExportsDir = document.getElementById('input-exports-dir');
    this.btnSaveExportsDir = document.getElementById('btn-save-exports-dir');
    this.btnSaveExportsDirText = document.getElementById('btn-save-exports-dir-text');
    this.exportsDirFeedback = document.getElementById('exports-dir-feedback');
    this.packBuilderRow = document.getElementById('packbuilder-row');
    this.packBuilderSizeNote = document.getElementById('packbuilder-size-note');
    this.packBuilderRemoveConfirm = document.getElementById('packbuilder-remove-confirm');
    this.packBuilderRemoveFeedback = document.getElementById('packbuilder-remove-feedback');
    this.btnRemovePackBuilder = document.getElementById('btn-remove-packbuilder');
    this.btnRemovePackBuilderText = document.getElementById('btn-remove-packbuilder-text');
    this.btnCancelRemovePackBuilder = document.getElementById('btn-cancel-remove-packbuilder');
    this.btnConfirmRemovePackBuilder = document.getElementById('btn-confirm-remove-packbuilder');
    this.micSyncStatus = document.getElementById('mic-sync-status');
    this.btnMicSync = document.getElementById('btn-mic-sync');
    this.micSyncPanel = document.getElementById('mic-sync-panel');
    this.micSyncMessage = document.getElementById('mic-sync-message');
    this.btnStartMicSync = document.getElementById('btn-start-mic-sync');
    this.btnStartClapping = document.getElementById('btn-start-clapping');
    this.btnClapInstead = document.getElementById('btn-clap-instead');
    this.btnCancelMicSync = document.getElementById('btn-cancel-mic-sync');
    this.roomCheckStatus = document.getElementById('room-check-status');
    this.btnRoomCheck = document.getElementById('btn-room-check');
    this.roomCheckPanel = document.getElementById('room-check-panel');
    this.roomCheckMessage = document.getElementById('room-check-message');
    this.roomCheckProgress = document.getElementById('room-check-progress');
    this.roomCheckProgressFill = document.getElementById('room-check-progress-fill');
    this.btnStartRoomCheck = document.getElementById('btn-start-room-check');
    this.btnCancelRoomCheck = document.getElementById('btn-cancel-room-check');
    this.roomCheckCard = document.getElementById('room-check-card');
    this.roomCheckVerdict = document.getElementById('room-check-verdict');
    this.roomCheckLight = document.getElementById('room-check-light');
    this.roomCheckWord = document.getElementById('room-check-word');
    this.roomCheckSentence = document.getElementById('room-check-sentence');
    this.roomCheckAdvice = document.getElementById('room-check-advice');
    this.btnRoomCheckStandard = document.getElementById('btn-room-check-standard');
    this.roomCheckLoud = document.getElementById('room-check-loud');
    this.roomCheckLoudResult = document.getElementById('room-check-loud-result');
    this.btnRoomLoudLine = document.getElementById('btn-room-loud-line');
    this.btnRoomCheckAgain = document.getElementById('btn-room-check-again');
    this.roomCheckRefresh = document.getElementById('room-check-refresh');
    this.roomCheckRefreshText = document.getElementById('room-check-refresh-text');
    this.btnRoomCheckRefresh = document.getElementById('btn-room-check-refresh');

    // Navigation buttons
    this.btnPrevLine = document.getElementById('btn-prev-line');
    this.btnNextLine = document.getElementById('btn-next-line');
    this.boothDoneAsk = document.getElementById('booth-done-ask');
    this.boothDoneAskText = document.getElementById('booth-done-ask-text');
    this.btnJumpScreening = document.getElementById('btn-jump-screening');

    // Screening elements
    this.screeningVideo = document.getElementById('screening-video');
    this.screeningVideo.muted = true;
    this.screeningVideo.volume = 0;

    this.screeningStatusDesc = document.getElementById('screening-status-desc');
    this.btnScreeningPlayPause = document.getElementById('btn-screening-play-pause');
    this.screeningPlayLabel = document.getElementById('screening-play-label');
    this.btnScreeningReplay = document.getElementById('btn-screening-replay');
    this.screeningSourceLabel = document.getElementById('screening-source-label');
    this.screeningSourceText = document.getElementById('screening-source-text');
    // The timeline under the video and In this dub (screening.js)
    this.screeningTrack = document.getElementById('screening-track');
    this.screeningTrackPlayed = document.getElementById('screening-track-played');
    this.screeningTrackThumb = document.getElementById('screening-track-thumb');
    this.screeningTrackTicks = document.getElementById('screening-track-ticks');
    this.screeningTimeElapsed = document.getElementById('screening-time-elapsed');
    this.screeningTimeTotal = document.getElementById('screening-time-total');
    this.screeningLines = document.getElementById('screening-lines');
    this.screeningLinesSummary = document.getElementById('screening-lines-summary');
    this.screeningLinesList = document.getElementById('screening-lines-list');
    // A drag on the timeline: where the thumb is until it is let go (null when not dragging).
    this.premiereDragTime = null;
    this.screeningSaveError = document.getElementById('screening-save-error');
    this.screeningSaveErrorText = document.getElementById('screening-save-error-text');
    this.btnSaveRetry = document.getElementById('btn-save-retry');
    // Save (host) / Download video (member): the main part, the chevron and its menu.
    this.screeningSave = document.getElementById('screening-save');
    this.btnExportVideo = document.getElementById('btn-export-video');
    this.labelExportBtn = document.getElementById('label-export-btn');
    this.btnSaveMenu = document.getElementById('btn-save-menu');
    this.saveMenu = document.getElementById('save-menu');
    this.saveMenuEditing = document.getElementById('save-menu-editing');
    this.saveMenuRows = {
      '16:9': document.getElementById('save-menu-video-169'),
      '9:16': document.getElementById('save-menu-video-916'),
      stems: document.getElementById('save-menu-stems'),
      project: document.getElementById('save-menu-project'),
    };
    // A video was saved and then the mix changed: Save reads "Mix changed · Save again".
    this.exportStale = false;
    // Why a render failed, per aspect, from export_failed (or a refused request).
    this.exportFailures = {};
    // Separate tracks and the editing project saved into the export folder this visit.
    this.editingSaved = { stems: false, project: false };
    // A finished video that arrived mid-play: it swaps in at the next pause.
    this.pendingExportSwap = null;

    // Mix: presets for the host, the host's choice read-only for members
    this.screeningMixSummary = document.getElementById('screening-mix-summary');
    this.screeningMixHost = document.getElementById('screening-mix-host');
    this.screeningMixMember = document.getElementById('screening-mix-member');
    this.screeningMixMemberPreset = document.getElementById('screening-mix-member-preset');
    this.mixPresetButtons = Array.from(document.querySelectorAll('#screening-mix .mix-preset'));

    // Screening Master Audio Stem Mixer Elements
    this.sliderScreeningBalance = document.getElementById('slider-screening-balance');
    this.valScreeningBalance = document.getElementById('val-screening-balance');
    this.screeningBalance = 50; // 0 = Music Dominant, 50 = Balanced, 100 = Vocals Dominant
    this.screeningBackingGainNode = null;
    this.screeningVocalGainNode = null;
    this.isUsingExportedVideo = false;

    // Smart Dialogue Loudness & Prominence Controls
    this.btnAutoMatchGain = document.getElementById('btn-auto-match-gain');
    this.badgeGainMatch = document.getElementById('badge-gain-match');
    this.sliderDialoguePresence = document.getElementById('slider-dialogue-presence');
    this.valDialoguePresence = document.getElementById('val-dialogue-presence');
    this.masterDialoguePresence = 0.0;
    this.screeningSyncRafId = null;

    // The export modal (export.js): rendering, timeout, failed and done
    this.modalExportRendering = document.getElementById('modal-export-rendering');
    this.exportModalReel = document.getElementById('export-modal-reel');
    this.exportModalIconDone = document.getElementById('export-modal-icon-done');
    this.exportModalIconFailed = document.getElementById('export-modal-icon-failed');
    this.exportModalBadges = document.getElementById('export-modal-badges');
    this.exportModalBadge = document.getElementById('export-modal-badge');
    this.exportModalTitle = document.getElementById('export-modal-title');
    this.exportModalStatusText = document.getElementById('export-modal-status-text');
    this.exportModalSteps = document.getElementById('export-modal-steps');
    this.exportModalProgress = document.getElementById('export-modal-progress');
    this.modalStepDsp = document.getElementById('modal-step-dsp');
    this.modalStepMux = document.getElementById('modal-step-mux');
    this.connectorDspMux = document.getElementById('connector-dsp-mux');
    this.exportModalReassurance = document.getElementById('export-modal-reassurance');
    this.exportModalActions = document.getElementById('export-modal-actions');
    this.exportModalFailedActions = document.getElementById('export-modal-failed-actions');
    this.exportModalTimeoutActions = document.getElementById('export-modal-timeout-actions');
    this.btnModalCloseView = document.getElementById('btn-modal-close-view');
    this.btnModalCloseX = document.getElementById('btn-modal-close-x');
    this.btnModalReveal = document.getElementById('btn-modal-reveal');
    this.btnModalMake916 = document.getElementById('btn-modal-make-916');
    this.btnModalDownload169 = document.getElementById('btn-modal-download-169');
    this.btnModalDownload916 = document.getElementById('btn-modal-download-916');
    this.btnModalRetry = document.getElementById('btn-modal-retry');
    this.btnModalCloseFailed = document.getElementById('btn-modal-close-failed');
    this.btnModalKeepWorking = document.getElementById('btn-modal-keep-working');
    // openDialog's close() while the export modal is open.
    this.closeExportDialog = null;
    // A remote host's Download for a format not saved yet: downloaded once it is made.
    this.exportDownloadAfter = null;

    // Import Loading Overlay
    this.modalImportLoading = document.getElementById('modal-import-loading');

    // Global Interaction Lock Flags
    this.isRenderingExport = false;
    // Takes save in the background, one line at a time: line_id -> the take's upload fields.
    // Only that line is locked (its record button, Voice and Takes).
    this.savingLines = {};
    // Takes whose upload failed, kept in memory until they upload or are discarded:
    // line_id -> [{ fields, blob, recordedBuffer }]. Retried when the room is back.
    this.pendingUploads = {};
    // setInterval id of exportFinalVideo's status poll, so export_failed can stop it.
    this.exportPollInterval = null;

    // Waveform canvas with real-time drag callbacks
    const canvas = document.getElementById('waveform-canvas');
    this.waveform = new WaveformRenderer(canvas, {
      onOffsetChange: (offsetMs) => {
        this.setNudgeValue(offsetMs, false);
      },
      onOffsetCommit: (offsetMs) => {
        this.syncTakeParams();
      },
    });

    // Initialize Analog Guitar Amp Knobs
    this.knobs = initAllKnobs();

    this.inputUserName.value = this.user.name;
    this.updateUserUI();
  }

  /** Toggle expand/collapse on booth and theater video containers */
  initVideoExpand() {
    const pairs = [
      { btnId: 'btn-expand-video', selector: '.stage-main-col .video-container' },
      { btnId: 'btn-expand-theater-video', selector: '.theater-player' },
    ];
    pairs.forEach(({ btnId, selector }) => {
      const btn = document.getElementById(btnId);
      const el = document.querySelector(selector);
      if (!btn || !el) return;
      btn.addEventListener('click', () => {
        el.classList.toggle('video-expanded');
        const expanded = el.classList.contains('video-expanded');
        btn.setAttribute('aria-pressed', String(expanded));
        btn.dataset.tip = expanded ? 'Collapse video' : 'Expand video';
        // Update icon to collapse arrows when expanded
        btn.innerHTML = expanded
          ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v5H3M21 8h-5V3M3 16h5v5M16 21v-5h5"/></svg>`
          : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>`;
      });
    });
  }

  initEvents() {
    this.initVideoPrompterSplitter();
    this.initVideoExpand();
    this.initModeDropdown();
    initTooltips();
    initShortcutSheet({
      opener: document.getElementById('btn-shortcuts'),
      // Mid-take the sheet would sit over the take, and Space couldn't stop it.
      // On the join card and You left with no DubMate of your own, ? is hidden (showView).
      isBlocked: () => this.isAudioSettingsOpen() || this.isRenderingExport
        || this.recordState === 'countdown' || this.recordState === 'recording'
        || document.body.classList.contains('no-home-chrome'),
      getView: () => this.currentView,
      onAbout: (returnFocus) => this.openAbout(returnFocus),
    });
    this.initAbout();

    const btnLeaveRoom = document.getElementById('btn-leave-room');
    if (btnLeaveRoom) {
      btnLeaveRoom.addEventListener('click', () => this.confirmLeaveRoom());
    }

    this.inputUserName.addEventListener('input', (e) => {
      this.user.name = e.target.value;
      this.saveUser();
      this.updateUserUI();
      if (cleanName(this.user.name)) setFieldError(this.inputUserName, '');
    });

    this.inputUserName.addEventListener('focus', () => {
      if (/^Actor\s+\d+$/i.test((this.inputUserName.value || '').trim())) {
        this.inputUserName.select();
      }
    });

    this.inputUserName.addEventListener('blur', () => {
      const name = cleanName(this.user.name);
      if (name === this.user.name) return;
      this.user.name = name;
      this.inputUserName.value = name;
      this.saveUser();
      this.updateUserUI();
    });

    this.btnCreateRoom.addEventListener('click', () => this.createRoom());
    this.initCodeForm(document.getElementById('form-join-room'));
    this.initCodeForm(document.getElementById('join-missing-form'));
    this.initCodeForm(document.getElementById('form-left-join'));
    document.getElementById('btn-rejoin-room')?.addEventListener('click', () => this.rejoinRoom());
    const joinForm = document.getElementById('join-form');
    joinForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitJoinCard();
    });
    document.getElementById('input-join-name')?.addEventListener('input', (e) => {
      setFieldError(e.target, '');
      this.renderJoinCardIdentity();
    });
    this.initSceneMenu();
    if (this.btnRescanPacks) {
      this.btnRescanPacks.addEventListener('click', () => this.rescanPacksDirectory());
    }

    if (this.btnImportPack && this.inputPackZip) {
      this.btnImportPack.addEventListener('click', () => {
        this.inputPackZip.click();
      });
      this.inputPackZip.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) {
          this.uploadPackZip(file);
        }
      });
    }

    if (this.btnOpenPackFolder) {
      this.btnOpenPackFolder.addEventListener('click', () => this.openPackConfigModal());
    }
    if (this.btnClosePackConfig) {
      this.btnClosePackConfig.addEventListener('click', () => this.closePackConfigModal());
    }
    if (this.btnSavePackConfig) {
      this.btnSavePackConfig.addEventListener('click', () => this.savePackConfig());
    }
    if (this.webInputPackPath) {
      this.webInputPackPath.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this.savePackConfig();
      });
    }

    const packPanel = document.querySelector('.panel-pack-selector');
    if (packPanel && this.packDropzone) {
      let dragCounter = 0;

      packPanel.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dragCounter++;
        this.packDropzone.style.display = 'flex';
      });

      packPanel.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      });

      packPanel.addEventListener('dragleave', (e) => {
        e.preventDefault();
        dragCounter--;
        if (dragCounter <= 0) {
          dragCounter = 0;
          this.packDropzone.style.display = 'none';
        }
      });

      packPanel.addEventListener('drop', (e) => {
        e.preventDefault();
        dragCounter = 0;
        this.packDropzone.style.display = 'none';
        const file = e.dataTransfer?.files?.[0];
        if (file) {
          this.uploadPackZip(file);
        }
      });
    }

    if (this.inputPackSearch) {
      this.inputPackSearch.addEventListener('input', (e) => {
        this.handlePackSearch(e.target.value);
      });
      this.inputPackSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          this.clearPackSearch();
        }
      });
    }

    if (this.btnClearSearch) {
      this.btnClearSearch.addEventListener('click', () => {
        this.clearPackSearch();
      });
    }

    // Global shortcut '/' to quickly focus the scene pack search bar
    document.addEventListener('keydown', (e) => {
      if (isDialogOpen()) return;
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
        if (this.inputPackSearch && this.views.landing?.classList.contains('active')) {
          e.preventDefault();
          this.inputPackSearch.focus();
          this.inputPackSearch.select();
        }
      }
    });

    this.btnCopyInvite.addEventListener('click', () => this.copyRoomLink());
    if (this.btnGetScene) this.btnGetScene.addEventListener('click', () => this.getThisScene());
    // The room pill copies the invite on the room screens; in the lobby it only shows the code.
    const copyFromBadge = () => {
      if (!this.headerRoomBadge.classList.contains('is-code-only')) this.copyRoomLink();
    };
    this.headerRoomBadge.addEventListener('click', copyFromBadge);
    this.headerRoomBadge.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      copyFromBadge();
    });
    this.initLobbyEvents();

    this.btnStartSession.addEventListener('click', () => {
      // Only the host sees Start (renderLobbyState) and moves everyone. The check stays
      // for a stale render: a member would only open their own booth, never set_status.
      if (this.isHost({ allowDummy: true })) this.socket.setStatus('recording');
      this.showView('booth');
      this.loadBoothLine(this.findFirstAssignedLine());
    });

    // A guest who stepped back to the lobby while recording is on: this only moves them.
    if (this.btnBackToBooth) {
      this.btnBackToBooth.addEventListener('click', () => {
        this.showView('booth');
        this.loadBoothLine(this.findFirstAssignedLine());
      });
    }
    // The same while the premiere is on: back to it, as the Premiere step does.
    if (this.btnBackToPremiere) {
      this.btnBackToPremiere.addEventListener('click', () => {
        this.showView('screening');
        this.setupScreeningView();
        this.broadcastMyStatus('screening');
      });
    }

    // Studio Breadcrumbs Navigation
    if (this.navStepLobby) {
      this.navStepLobby.addEventListener('click', () => {
        this.cancelCurrentCountdown();
        this.showView('lobby');
        this.broadcastMyStatus('lobby');
      });
    }

    if (this.navStepBooth) {
      this.navStepBooth.addEventListener('click', () => {
        this.cancelCurrentCountdown();
        this.showView('booth');
        this.loadBoothLine(this.currentLineIndex);
        this.broadcastMyStatus('booth');
      });
    }

    if (this.navStepScreening) {
      this.navStepScreening.addEventListener('click', () => {
        this.cancelCurrentCountdown();
        this.showView('screening');
        this.setupScreeningView();
        this.broadcastMyStatus('screening');
      });
    }

    this.btnJumpScreening.addEventListener('click', () => {
      this.cancelCurrentCountdown();
      this.showView('screening');
      this.setupScreeningView();
      this.broadcastMyStatus('screening');
    });

    // Premiere Readiness & Filter Events
    this.btnToggleReady.addEventListener('click', () => this.toggleMyReadiness());
    this.btnLaunchPremiere.addEventListener('click', () => this.launchGroupPremiere());
    this.btnToggleFilterLines.addEventListener('click', () => this.toggleFilterLines());

    // Record & Playback Controls
    this.btnRecordMain.addEventListener('click', () => this.toggleRecording());
    this.btnPlayOrig.addEventListener('click', () => this.pressTransport('original'));
    this.btnPreviewTake.addEventListener('click', () => this.pressTransport('take'));
    document.getElementById('btn-mic-sync-settings')?.addEventListener('click', () => {
      this.hideMicSyncHint();
      this.openAudioSettings();
    });
    document.getElementById('btn-mic-sync-dismiss')?.addEventListener('click', () => this.hideMicSyncHint());

    this.sliderBackingVol.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      this.valBackingVol.innerText = `${val}%`;
      e.target.setAttribute('aria-valuetext', `${val} percent`);
      this.audio.backingVolume = val / 100.0;
    });

    this.checkMetronome.addEventListener('change', (e) => {
      this.audio.metronomeEnabled = e.target.checked;
    });

    this.sliderNudge.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      this.setNudgeValue(val, true);
    });

    document.querySelectorAll('.btn-nudge').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.dataset.nudge;
        if (val === 'reset') {
          // Auto: back to the take's automatic timing (0 for takes from before it existed).
          const autoMs = this.takeForLine(this.currentLineIndex)?.auto_offset_ms;
          this.setNudgeValue(typeof autoMs === 'number' ? autoMs : 0, true);
        } else {
          const current = parseInt(this.sliderNudge.value, 10);
          this.setNudgeValue(current + parseInt(val, 10), true);
        }
      });
    });

    // Level is not an effect: a gain after the take's sound, sent with its timing.
    this.sliderGain.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      this.valGain.textContent = this.gainText(val);
      this.audio.setGain(val);
      this.syncTakeParams();
      this.renderGainMatchBadge(this.takeForLine(this.currentLineIndex));
    });

    if (this.btnAutoMatchGain) {
      this.btnAutoMatchGain.addEventListener('click', () => {
        const take = this.takeForLine(this.currentLineIndex);
        if (take && take.auto_gain_db !== undefined) {
          // The dial moves in 0.5 dB steps; the take gets the exact matched level.
          const targetGain = parseFloat(take.auto_gain_db);
          this.sliderGain.value = targetGain;
          this.valGain.textContent = this.gainText(targetGain);
          this.audio.setGain(targetGain);
          this.updateKnobsVisuals();
          this.syncTakeParams({ gainDb: targetGain });
          this.renderGainMatchBadge(take);
        }
      });
    }

    this.btnPrevLine.addEventListener('click', () => this.stepLine(-1));
    this.btnNextLine.addEventListener('click', () => this.stepLine(1));
    document.getElementById('btn-done-keep-recording')?.addEventListener('click', () => this.hideDoneAsk({ focusNext: true }));
    document.getElementById('btn-done-mark-ready')?.addEventListener('click', () => {
      this.hideDoneAsk();
      this.finishMyLines();
    });
    this.btnOriginalSpeed?.addEventListener('click', () => this.playAtOriginalSpeed());

    // Studio Noise Reduction Synchronization Listeners
    const onNoiseToggleChange = (e) => {
      this.setNoiseReduction(e.target.checked);
    };

    if (this.checkNoiseReduction) {
      this.checkNoiseReduction.checked = this.applyNoiseReduction;
      this.checkNoiseReduction.addEventListener('change', onNoiseToggleChange);
    }

    this.initAudioSettingsEvents();
    this.initMicSyncEvents();
    this.initMicCardEvents();
    this.initVoiceRackEvents();
    this.initTakesCardEvents();
    this.initRoomCheckEvents();

    // Studio & Screening Keyboard Shortcuts
    // Booth: Space (Record), Esc (cancel the count-in), [ / ] (Micro-Nudge ±25ms/±100ms). With Shift
    // most layouts report { / }.
    // T (the take in the dub), A (switch Original/Take), , and . (previous/next line), E (All
    // effects; Esc closes it); the Takes card handles its own arrows, P, Enter and Delete
    // (takes_card.js).
    // The list the user sees is SHORTCUT_GROUPS in shortcuts.js; keep the two in step.
    // Screening: Space (Play/Pause), KeyR (Replay / Seek to 0:00), ←/→ (5 s), , and . (line starts)
    window.addEventListener('keydown', (e) => {
      // The shortcut sheet, the export modal (or another openDialog window) handles its own keys.
      if (isDialogOpen()) return;

      // Escape closes Audio settings and the booth's inline questions
      if (e.key === 'Escape') {
        if (this.isAudioSettingsOpen()) {
          this.closeAudioSettings();
          return;
        }
        // Esc cancels the count-in. While recording it does nothing: a stray Esc never loses a take.
        if (this.views.booth.classList.contains('active')
            && (this.recordState === 'countdown' || this.recordState === 'recording')) {
          e.preventDefault();
          if (this.recordState === 'countdown') this.cancelCurrentCountdown();
          return;
        }
        // The inline questions (For's wider scope, Done with lines left) answer Esc as Cancel.
        if (this.views.booth.classList.contains('active') && this.voiceScopeAsking) {
          e.preventDefault();
          this.cancelVoiceScope();
          return;
        }
        if (this.views.booth.classList.contains('active') && this.boothDoneAsk && !this.boothDoneAsk.hidden) {
          e.preventDefault();
          this.hideDoneAsk({ focusNext: true });
          return;
        }
        // All effects closes from anywhere in the booth but an open list or a text field.
        if (this.views.booth.classList.contains('active') && this.isAllEffectsOpen()
            && !['SELECT', 'TEXTAREA'].includes(e.target.tagName) && !e.target.isContentEditable) {
          e.preventDefault();
          this.toggleAllEffects(false);
          return;
        }
      }

      // Ignore shortcut triggers when locked or when user is focused in text/input fields
      if (this.isRenderingExport) {
        return;
      }

      // Never let booth/screening transport shortcuts fire behind the modal
      // audio settings panel (Space would otherwise start a recording).
      if (this.isAudioSettingsOpen()) {
        return;
      }

      if (
        e.target.tagName === 'INPUT' ||
        e.target.tagName === 'TEXTAREA' ||
        e.target.tagName === 'SELECT' ||
        e.target.isContentEditable
      ) {
        return;
      }

      if (this.views.booth.classList.contains('active')) {
        // A take's timing doesn't change while its line saves (the nudges are locked too).
        const lineSaving = !!this.savingTake(this.roomState?.pack?.lines?.[this.currentLineIndex]);
        // Counting in or recording, the single-letter keys would stop the take and lose it,
        // and the timing row is inert.
        const taking = this.recordState === 'countdown' || this.recordState === 'recording';
        if (e.code === 'Space') {
          // Space presses a focused ▶, ⋯, Undo, answer, who's-here button or line chip
          // (which picks that line) instead of recording.
          if (e.target.closest?.('#takes-list button, #booth-done-ask button, .voice-scope-ask button, .presence-stack, #timeline-chips .chip-item')) return;
          e.preventDefault();
          this.toggleRecording();
        } else if (e.key === '[' || e.key === '{') {
          e.preventDefault();
          const delta = e.shiftKey ? -100 : -25;
          if (!lineSaving && !taking) this.setNudgeValue(parseInt(this.sliderNudge.value, 10) + delta, true);
        } else if (e.key === ']' || e.key === '}') {
          e.preventDefault();
          const delta = e.shiftKey ? 100 : 25;
          if (!lineSaving && !taking) this.setNudgeValue(parseInt(this.sliderNudge.value, 10) + delta, true);
        } else if (!taking && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.closest?.('.analog-dial-wrapper')) {
          const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
          const action = { t: () => this.focusPickedTake(), a: () => this.switchTransportSide(),
            ',': () => this.stepLine(-1), '.': () => this.stepLine(1), e: () => this.toggleAllEffects() }[key];
          if (action) {
            e.preventDefault();
            action();
          }
        }
      } else if (this.views.screening.classList.contains('active')) {
        if (e.code === 'Space') {
          // A focused control gets its own Space (a section opens, a preset is picked, a
          // button is pressed); only the video, the timeline and the page play for everyone.
          if (e.target.closest?.('button, summary, a, [role="radio"], [role="menuitem"]')) return;
          e.preventDefault();
          this.handleScreeningPlayPause();
        } else if (e.code === 'KeyR' || e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          this.handleScreeningReplay();
        } else if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.defaultPrevented
            && !e.target.closest?.('[role="menu"], [role="radiogroup"]')) {
          // The Save menu and the Mix presets use the arrows themselves.
          const step = { ArrowLeft: -5, ArrowRight: 5 }[e.key];
          if (step) {
            e.preventDefault();
            this.seekPremiere((this.screeningVideo.currentTime || 0) + step);
          } else if (e.key === ',' || e.key === '.') {
            e.preventDefault();
            this.stepPremiereLine(e.key === ',' ? -1 : 1);
          }
        }
      }
    });

    this.initExportEvents();

    this.initScreeningEvents();

    this.socket.on('connection_state', (data) => {
      const wasLost = !!this._connectionLost;
      this.renderConnectionState(data.payload || {});
      const open = data.payload?.state === 'open';
      // Offline, takes can't upload: the take lane dims. Back, the waiting ones go up again.
      this.waveform.setTakeLaneDimmed(!open);
      if (this.roomState) this.updateRecordButtonUI();
      if (open) this.retryWaitingTakes();
      // The engine's join forgets where you were and whether you were ready, and while
      // it had given up those changes weren't sent. Say them again once it is back,
      // after the join and the queued changes (both go out right after this event).
      if (data.payload?.state === 'open' && wasLost) {
        setTimeout(() => {
          if (this.socket.connectionState !== 'open') return;
          if (['lobby', 'booth', 'screening'].includes(this.currentView)) this.broadcastMyStatus(this.currentView);
        }, 0);
      }
    });

    // The offline queue had to drop a change. The pill says so while the room is
    // away; once it is back, the same line stays as a toast until closed.
    this.socket.on('queue_overflow', (data) => {
      if (data?.payload?.recovered) {
        this._connectionOverflowed = false;
        this.showToast(CONNECTION_COPY.overflow, { tone: 'error' });
        return;
      }
      this._connectionOverflowed = true;
      this.renderConnectionState({ state: this.socket.connectionState });
    });

    document.getElementById('btn-connection-action')?.addEventListener('click', () => {
      if (this.isStaleTab) window.location.reload();
      else this.socket.retryNow();
    });
    document.getElementById('btn-connection-leave')?.addEventListener('click', () => this.confirmLeaveRoom());

    // A message that could not be sent is a change the user thinks they made and
    // nobody else will ever see. Say so rather than dropping it in silence.
    this.socket.on('send_failed', () => {
      if (this._sendFailureToastAt && Date.now() - this._sendFailureToastAt < 5000) return;
      this._sendFailureToastAt = Date.now();
      this.showToast("You're offline. That change wasn't saved.", { tone: 'error' });
    });

    // The room refused something this page asked for (a guest's casting change, or a
    // guest starting recording from an old page). Say why, then show the room as it
    // really is, since this page may already have drawn the change. The connect-time
    // "Room not found" has no payload and is room_socket.js's to handle.
    this.socket.on('error', async (data) => {
      const message = data?.payload?.message;
      if (!message) return;
      this.showToast(message, { tone: 'error' });
      const roomId = this.roomState?.room_id;
      if (!roomId) return;
      try {
        const res = await fetch(`/api/rooms/${roomId}`);
        if (!res.ok) return;
        if (!this.applyIncomingState({ state: await res.json() })) return;
      } catch (e) {
        return;
      }
      if (this.currentView === 'lobby') {
        this.renderLobbyState();
      }
      if (this.currentView === 'booth') {
        this.renderTimelineChips();
        this.renderTakesCard();
      }
      this.renderCastActivityHUD();
      this.updateScreeningControls();
    });

    // Socket events
    // room_socket emits the typed event before '*', so every typed handler that
    // reads this.roomState merges the incoming state first. The merge is
    // idempotent, so running it again here is harmless.
    this.socket.on('*', (data) => {
      if (data.state) {
        if (!this.applyIncomingState(data)) return;
        this.syncRefreshingFromState();

        if (this.currentView === 'lobby') {
          this.renderLobbyState();
        }
        if (this.currentView === 'booth') {
          this.renderTimelineChips();
          this.renderTakesCard();
        }
        this.renderCastActivityHUD();
        this.updateScreeningControls();
        // In this dub and the timeline's ticks follow takes and casting.
        if (this.currentView === 'screening' && PREMIERE_LINE_EVENTS.includes(data.type)) this.renderPremiereLines();
      }
    });

    this.socket.on('cast_evenly', (data) => {
      if (data?.payload?.triggered_by === this.user.id) this.showToast('Characters shared out evenly.');
    });

    this.socket.on('user_status_updated', (data) => {
      const before = this.roomState?.users;
      if (!this.applyIncomingState(data)) return;
      if (this.roomState && data.payload?.user) {
        this.roomState.users[data.payload.user_id] = data.payload.user;
        this.announceCastChange(data.type, before, data.payload.user);
        this.renderCastActivityHUD();
      }
    });

    // Joins and leaves are read out once each (the cast strip itself is not a live region).
    // user_connected covers someone coming back: their join then finds them online already.
    for (const type of ['user_joined', 'user_connected', 'user_disconnected']) {
      this.socket.on(type, (data) => {
        const before = this.roomState?.users;
        if (!this.applyIncomingState(data)) return;
        this.announceCastChange(type, before, this.roomState.users?.[data.payload?.user_id]);
        if (type === 'user_joined') this.noteOwnJoin(data.payload);
      });
    }

    this.socket.on('take_recorded', async (data) => {
      if (!this.applyIncomingState(data)) return;
      const lineIdx = data.payload?.line_index;
      const take = this.takeForLine(lineIdx);
      // Invalidate old take buffer from audio engine cache immediately
      this.audio.evictTakeCache(take);

      // Preload updated buffer for instant premiere playback
      if (take && take.url) {
        try {
          const freshBuf = await this.audio.loadAudioBuffer(take.url, true);
          this.screeningBuffers.set(take.url, freshBuf);
        } catch (e) { }
      }

      if (lineIdx === this.currentLineIndex) {
        // Counting in or recording on this line: show the new take, don't cancel yours.
        if (this.recordState === 'countdown' || this.recordState === 'recording') this.renderTakesCard();
        else this.loadBoothLine(lineIdx);
      }
      this.renderTimelineChips();
      this.renderCastActivityHUD();

      // Your own take was already announced when its upload finished (booth.js).
      if (data.payload?.user_id !== this.user.id) {
        const userName = data.payload?.user_name || take?.user_name || 'Cast member';
        this.showToast(`${userName} recorded line ${(lineIdx !== undefined ? lineIdx + 1 : '')}`);
      }
    });

    // Someone put another take in the dub, or deleted one: the line now plays a different take.
    const onTakeChanged = (data) => {
      const lineIdx = data.payload?.line_index;
      if (data.type === 'take_deleted') {
        // Look the take up before the new state drops it
        const line = this.roomState?.pack?.lines?.[lineIdx];
        this.audio.evictTakeCache(lineTakes(this.roomState?.takes, line).find((t) => t.take_id === data.payload?.take_id));
      }
      if (!this.applyIncomingState(data)) return;
      if (lineIdx === this.currentLineIndex) {
        // A delete that went out after its Undo time can land mid-take: don't cancel it.
        if (this.recordState === 'countdown' || this.recordState === 'recording') this.renderTakesCard();
        else this.loadBoothLine(lineIdx);
      }
      this.renderTimelineChips();
      this.renderCastActivityHUD();
    };
    this.socket.on('take_picked', onTakeChanged);
    this.socket.on('take_deleted', onTakeChanged);

    // The engine matched levels again after a sound change; a take that sat at its
    // matched level moved with it, so show the current take's new level.
    this.socket.on('levels_updated', (data) => {
      if (!this.applyIncomingState(data)) return;
      const take = this.currentView === 'booth' && this.takeForLine(this.currentLineIndex);
      if (!take || !(data.payload?.takes || []).some((t) => t.take_id === take.take_id)) return;
      this.showTakeLevel(take);
    });

    // Someone changed a character's or every line's sound, or a take's: play what now applies.
    this.socket.on('voice_updated', (data) => {
      if (this.applyIncomingState(data)) this.onRoomVoiceChanged();
    });
    this.socket.on('take_params_updated', (data) => {
      if (this.applyIncomingState(data)) this.onRoomVoiceChanged();
    });

    this.socket.on('status_changed', (data) => {
      if (!this.applyIncomingState(data)) return;
      const newStatus = data.payload?.status || data.status;
      // The lobby's waiting line and Back buttons follow the room's status, even while
      // this page is on another screen.
      this.renderLobbyState();
      if (newStatus === 'recording' && this.currentView === 'lobby') {
        this.showView('booth');
        this.loadBoothLine(this.findFirstAssignedLine());
        this.showToast("Recording has started");
      } else if (newStatus === 'screening' && this.currentView !== 'screening') {
        this.showView('screening');
        this.setupScreeningView();
      }
    });

    this.socket.on('warp_to_screening', (data) => {
      if (!this.applyIncomingState(data)) return;
      this.cancelCurrentCountdown();
      if (this.crumbPremiereLive) {
        this.crumbPremiereLive.style.display = 'inline-block';
      }
      this.showView('screening');
      this.setupScreeningView();
      this.broadcastMyStatus('screening');
      this.showToast("The premiere is starting");
    });

    this.socket.on('screening_sync', (data) => {
      this.handleIncomingScreeningSync(data.payload);
    });

    // A video's export state is the room's (state.exports), so Save and the status line
    // follow every render, whoever started it: the premiere's own, the host's Save, a 9:16.
    // Only the client that pressed Save has the export modal; its POST and poll drive it.
    this.socket.on('export_started', (data) => {
      this.applyIncomingState(data);
      const aspect = data.payload?.aspect_ratio === '9:16' ? '9:16' : '16:9';
      // A restart (the mix changed mid-render) stays in Saving…; this client's modal goes
      // back to mixing, which the engine does again.
      this.setExportState(aspect, 'processing');
      delete this.exportFailures[aspect];
      if (this.exportModalAspect === aspect && this.modalExportRendering?.dataset.state === 'rendering'
          && this.isExportModalOpen()) {
        this.updateExportModalStep(1, 'Mixing your takes…');
      }
      this.updateScreeningControls();
    });

    this.socket.on('export_ready', (data) => {
      if (!this.applyIncomingState(data)) return;
      const payload = data.payload || {};
      const aspect = payload.aspect_ratio === '9:16' ? '9:16' : '16:9';
      if (this.exportPollInterval && this.exportModalAspect === aspect) {
        // This client's poll would report it a tick later; stop it so it lands once.
        clearInterval(this.exportPollInterval);
        this.exportPollInterval = null;
        this.handleExportSuccess(payload);
      } else {
        this.onExportReady(aspect, payload.export_video_url);
      }
      if (aspect === '16:9') announce('The video is saved');
    });

    this.socket.on('export_failed', (data) => {
      this.applyIncomingState(data);
      const payload = data.payload || {};
      const aspect = payload.aspect_ratio === '9:16' ? '9:16' : '16:9';
      const err = new Error(payload.error || 'failed');
      this.setExportState(aspect, 'failed');
      // "The video didn't save: {reason}" sits next to its own Try again button.
      this.exportFailures[aspect] = this.friendlyError(err, 'Something went wrong.').replace(/\s*Try again\.?$/, '');
      if (this.isExportModalOpen() && this.exportModalAspect === aspect) {
        // The initiator's poll would report the same failure a tick later; stop it so
        // the failure is shown once.
        if (this.exportPollInterval) {
          clearInterval(this.exportPollInterval);
          this.exportPollInterval = null;
        }
        this.failExport(err);
      }
      this.updateScreeningControls();
    });

    // The takes or the mix changed and a saved (or saving) video was dropped.
    this.socket.on('export_invalidated', (data) => {
      // Read before the merge: the incoming state no longer lists the dropped video.
      if (this.exportState('16:9') === 'ready') this.exportStale = true;
      this.applyIncomingState(data);
      this.dropStaleExport();
      this.updateScreeningControls();
    });

    this.socket.on('cleanup_refreshed', (data) => this.onCleanupRefreshed(data));

    // This tab's own change comes back as an echo; applying it could move the slider back
    // mid-drag under lag, so it is skipped. Another tab's applies, even the same host's.
    this.socket.on('dialogue_presence_sync', (data) => {
      if (data.payload?.client_id === this.renderClientId()) return;
      const pres = parseFloat(data.payload?.presence_db ?? 0.0);
      this.masterDialoguePresence = pres;
      this.renderPresenceUI(pres);
      this.applyScreeningPresence();
      this.dropStaleExport();
    });

    this.socket.on('mix_balance_sync', (data) => {
      if (data.payload?.client_id === this.renderClientId()) return;
      const balance = Number(data.payload?.balance ?? 50);
      if (this.roomState) this.roomState.master_mix_balance = balance;
      this.setScreeningBalance(Number.isFinite(balance) ? Math.round(balance) : 50);
      this.dropStaleExport();
    });
  }

  /**
   * Reads out a change to someone else in the room, once: "{name} joined", "{name} left",
   * "{name} is ready". before is the users map from before the message was merged; with
   * none (this page's own first state) nothing is read.
   */
  announceCastChange(type, before, user) {
    if (!before || !user || user.id === this.user?.id) return;
    const was = before[user.id];
    if (type === 'user_joined' || type === 'user_connected') {
      if (user.is_online && !was?.is_online) announce(`${user.name} joined`);
    } else if (type === 'user_disconnected') {
      if (was?.is_online && !user.is_online) announce(`${user.name} left`);
    } else if (type === 'user_status_updated') {
      if (user.is_ready && !was?.is_ready) announce(`${user.name} is ready`);
    }
  }

  /**
   * Merges a socket message's room state into this.roomState. Local take peaks
   * are kept when the incoming take carries none, and the local line is always
   * kept. Safe to call more than once for the same message.
   * Returns false, and changes nothing, when the state comes from a different
   * DubMate version than this page (a tab left open across an update).
   */
  applyIncomingState(data) {
    if (!data || !data.state) return false;
    const incoming = data.state;
    if (incoming.state_version !== TAKE_STATE_VERSION) {
      this.showStaleTabNotice();
      return false;
    }
    if (!this.roomState) {
      this.roomState = incoming;
    } else {
      // Only the picked take carries peaks; keep the ones this tab already has.
      const knownPeaks = new Map();
      for (const entry of Object.values(this.roomState.takes || {})) {
        for (const take of entry?.takes || []) {
          if (take.peaks && take.peaks.length > 0) knownPeaks.set(take.take_id, take.peaks);
        }
      }
      const mergedTakes = {};
      for (const [lineId, entry] of Object.entries(incoming.takes || {})) {
        mergedTakes[lineId] = {
          ...entry,
          takes: (entry.takes || []).map((take) => ({
            ...take,
            peaks: (take.peaks && take.peaks.length > 0) ? take.peaks : (knownPeaks.get(take.take_id) || []),
          })),
        };
      }

      this.roomState = {
        ...this.roomState,
        ...incoming,
        pack: incoming.pack || this.roomState.pack,
        users: incoming.users || this.roomState.users,
        role_assignments: incoming.role_assignments || this.roomState.role_assignments,
        takes: mergedTakes,
        // Each actor moves through lines at their own pace
        current_line: this.currentLineIndex,
      };
    }
    return true;
  }

  /** A persistent notice for a tab whose code is older or newer than the room's engine. */
  showStaleTabNotice() {
    this.isStaleTab = true;
    const banner = document.getElementById('connection-banner');
    const text = document.getElementById('connection-banner-text');
    if (!banner || !text) return;
    clearTimeout(this._connectionBannerTimer);
    banner.classList.remove('is-recovered');
    banner.classList.add('is-failed');
    banner.removeAttribute('data-tip');
    banner.style.display = 'flex';
    text.innerText = CONNECTION_COPY.stale;
    this.setConnectionShortForm(CONNECTION_COPY.staleShort, CONNECTION_COPY.stale, { long: true });
    const action = document.getElementById('btn-connection-action');
    const leave = document.getElementById('btn-connection-leave');
    if (action) {
      action.textContent = 'Reload';
      action.hidden = false;
    }
    if (leave) leave.hidden = true;
  }

  initVideoPrompterSplitter() {
    const handle = this.prompterResizeHandle || document.getElementById('prompter-resize-handle');
    const videoContainer = this.stageVideo ? this.stageVideo.closest('.video-container') : document.querySelector('.video-container');
    if (!handle || !videoContainer) return;

    // Apply saved height preference or default fallback
    const savedHeight = localStorage.getItem('dubmate_video_height');
    if (savedHeight) {
      const parsed = parseInt(savedHeight, 10);
      if (!isNaN(parsed) && parsed >= 160 && parsed <= 500) {
        videoContainer.style.setProperty('--video-h', `${parsed}px`);
      }
    }

    let isDragging = false;
    let startY = 0;
    let startHeight = 0;
    let rafId = null;

    const endDrag = (e) => {
      if (!isDragging) return;
      isDragging = false;
      document.body.classList.remove('resizing');
      if (rafId) cancelAnimationFrame(rafId);

      if (e && e.pointerId) {
        try {
          handle.releasePointerCapture(e.pointerId);
        } catch (err) { }
      }

      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      window.removeEventListener('mouseup', endDrag);
      window.removeEventListener('blur', endDrag);

      const measured = videoContainer.getBoundingClientRect().height;
      const finalHeight = Math.round(measured || 0);
      if (finalHeight >= 160 && finalHeight <= 500) {
        localStorage.setItem('dubmate_video_height', finalHeight.toString());
      }
    };

    const onPointerDown = (e) => {
      e.preventDefault();
      isDragging = true;
      startY = e.clientY;
      const measured = videoContainer.getBoundingClientRect().height;
      startHeight = (measured && measured > 100) ? measured : 270;
      document.body.classList.add('resizing');

      try {
        handle.setPointerCapture(e.pointerId);
      } catch (err) { }

      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
      window.addEventListener('mouseup', endDrag);
      window.addEventListener('blur', endDrag);
    };

    const onPointerMove = (e) => {
      if (!isDragging) return;
      if (e.cancelable) e.preventDefault();

      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const deltaY = e.clientY - startY;
        const newHeight = startHeight + deltaY;
        const maxH = Math.min(Math.round(window.innerHeight * 0.52), 460);
        const clamped = Math.max(160, Math.min(maxH, Math.round(newHeight)));

        videoContainer.style.setProperty('--video-h', `${clamped}px`);
      });
    };

    // Double-click to snap reset to default (270px)
    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      videoContainer.style.removeProperty('--video-h');
      localStorage.removeItem('dubmate_video_height');
      this.showToast('Video size reset');
    });

    // Keyboard navigation (Arrow keys on handle)
    handle.addEventListener('keydown', (e) => {
      let handled = false;
      const measured = videoContainer.getBoundingClientRect().height;
      const currentH = (measured && measured > 100) ? measured : 270;
      const maxH = Math.min(Math.round(window.innerHeight * 0.52), 460);
      const step = 15;

      if (e.key === 'ArrowDown') {
        const nextH = Math.max(160, Math.min(maxH, currentH + step));
        videoContainer.style.setProperty('--video-h', `${Math.round(nextH)}px`);
        localStorage.setItem('dubmate_video_height', Math.round(nextH).toString());
        handled = true;
      } else if (e.key === 'ArrowUp') {
        const nextH = Math.max(160, Math.min(maxH, currentH - step));
        videoContainer.style.setProperty('--video-h', `${Math.round(nextH)}px`);
        localStorage.setItem('dubmate_video_height', Math.round(nextH).toString());
        handled = true;
      } else if (e.key === 'Enter' || e.key === ' ' || e.key === 'Home') {
        videoContainer.style.removeProperty('--video-h');
        localStorage.removeItem('dubmate_video_height');
        this.showToast('Video size reset');
        handled = true;
      }

      if (handled) {
        e.preventDefault();
      }
    });

    handle.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) endDrag();
    });
  }

  async initRouter() {
    captureHomeOriginParam();
    this.pointHomeLinksAtOwnEngine();
    // Pack Builder installing in the background (desktop app only). Not awaited.
    this.initPackBuilderInstall();
    await this.fetchPacks();
    this.loadEngineMicSync();

    // First-run audio setup / remembered device routing. Deliberately not
    // awaited so a slow permissions query cannot stall the router.
    this.initAudioSetupOnBoot().then(() => this.renderMicCard()).catch((err) => {
      console.warn('[DubMate] Audio setup bootstrap failed:', err);
    });

    const params = new URLSearchParams(window.location.search);
    const roomParam = params.get('room');
    const leftParam = params.get('left');
    const selectPackParam = params.get('select_pack');
    const invoke = window.__TAURI__?.core?.invoke;
    if (invoke && window.location.hostname === '127.0.0.1' && !roomParam) {
      // Older installations can run a newer studio bundle without the command.
      let code;
      try {
        code = await invoke('take_invite');
      } catch {
        // Studio 2.0 has no invite inbox.
      }
      if (typeof code === 'string' && /^[A-Z0-9-]{3,16}$/.test(code)) {
        this.showView('landing');
        document.getElementById('input-room-code').value = code;
        return this.joinRoomFromInput(document.getElementById('form-join-room'));
      }
    }
    if (roomParam && this.joinHandoff) {
      // Joined from the member's own DubMate, where they already gave their name.
      this.warnOnVersionMismatch();
      this.joinRoom(roomParam);
    } else if (roomParam) {
      // A link guest: the join card checks the code, then asks their name and colour.
      this.openJoinCard(roomParam);
    } else if (leftParam) {
      this.showLeftView(leftParam.trim().toUpperCase());
    } else {
      this.showView('landing');
      if (selectPackParam) {
        await this.selectPack(selectPackParam);
        const url = new URL(window.location.href);
        url.searchParams.delete('select_pack');
        window.history.replaceState(window.history.state, '', url);
      }
    }
  }

  showView(viewName) {
    // The home screen lists the packs of the engine serving this page. On a
    // host's tunnel page that is the host's engine, so go back to our own.
    if (viewName === 'landing' && this.goHome()) return;
    // A browser guest who left stays on the "You left" view (a failed rejoin
    // must not fall back to the host's home screen).
    if (viewName === 'landing' && this.currentView === 'left') viewName = 'left';
    // The join card and You left on a host's page, for someone with no DubMate of their
    // own: Audio, ? and the logo menu would open the host's settings and home screen.
    const noHome = (viewName === 'join' || viewName === 'left') && !this.hasHomeEngine();
    document.body.classList.toggle('no-home-chrome', noHome);
    // Who you are shows everywhere but the join card, where you are choosing it.
    if (this.headerUserPill) this.headerUserPill.style.display = viewName === 'join' ? 'none' : 'inline-flex';
    document.body.classList.remove('resizing');
    if (viewName !== 'booth') this.flushPendingDelete();
    this.currentView = viewName;
    this.cancelCurrentCountdown();
    // After the count-in is cancelled: ending a take gives the logo menu back (booth.js).
    document.getElementById('logo-dropdown-container')?.toggleAttribute('inert', noHome);
    this.stopScreeningSyncMonitor();
    Object.keys(this.views).forEach((k) => {
      this.views[k].classList.toggle('active', k === viewName);
    });
    this.audio.stopAllPlayback();
    if (this.stageVideo) {
      this.stageVideo.pause();
    }
    if (this.screeningVideo) {
      this.screeningVideo.pause();
    }
    if (viewName !== 'lobby') this.stopLinePreview();
    // The room pill is the copy control everywhere but the lobby (its title row has one).
    this.applyShareStatusToBadge();

    if (viewName === 'lobby') {
      this.renderLobbyState();
    } else if (viewName === 'booth') {
      this.renderTimelineChips();
    }

    // Toggle HUD & Breadcrumbs visibility. In a room the header compacts on narrow
    // windows so its Leave button stays in view (style.css .app-header.in-room).
    const inRoom = viewName !== 'landing' && !!this.roomState;
    document.querySelector('.app-header')?.classList.toggle('in-room', inRoom);
    if (this.castActivityBar) {
      // The booth bar and the lobby's title row say who's here, so they have no cast strip.
      const strip = this.roomState && !['landing', 'booth', 'lobby'].includes(viewName);
      this.castActivityBar.style.display = strip ? 'flex' : 'none';
      if (this.roomState) this.renderCastActivityHUD();
    }
    if (this.studioBreadcrumbs) {
      this.studioBreadcrumbs.style.display = (viewName === 'landing' || !this.roomState) ? 'none' : 'flex';
      this.navStepLobby.classList.toggle('active', viewName === 'lobby');
      this.navStepBooth.classList.toggle('active', viewName === 'booth');
      this.navStepScreening.classList.toggle('active', viewName === 'screening');
      if (this.crumbPremiereLive) {
        const isScreening = this.roomState?.status === 'screening' || viewName === 'screening';
        this.crumbPremiereLive.style.display = isScreening ? 'inline-block' : 'none';
      }
    }

    if (viewName === 'landing') {
      // The hero introduces DubMate until the first room.
      if (this.heroBanner) this.heroBanner.hidden = localStorage.getItem(FIRST_ROOM_KEY) === '1';
      if (this.isEngineLocal()) this.loadRecentSessions();
      if (!this.packs || this.packs.length === 0) {
        this.fetchPacks();
      } else {
        this.renderPacks();
      }
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  updateKnobsVisuals() {
    if (this.knobs && Array.isArray(this.knobs)) {
      this.knobs.forEach(item => {
        if (item.knob && typeof item.knob.updateVisuals === 'function') {
          item.knob.updateVisuals();
        }
      });
    }
  }

  /** Asks first, in the app; resolves true only if the user actually left. */
  confirmLeaveRoom() {
    const overlay = document.getElementById('modal-leave-room');
    const code = this.roomState?.room_id || '';
    document.getElementById('leave-room-text').textContent = code
      ? `Your takes stay in it. Rejoin any time with the code ${code}.`
      : 'Your takes stay in it.';
    return new Promise((resolve) => {
      let answered = false;
      const close = openDialog(overlay, {
        // Escape, a backdrop click and Stay all keep you in the room.
        onClose: () => {
          if (!answered) resolve(false);
        },
      });
      const answer = (left) => {
        answered = true;
        close();
        if (left) this.leaveRoom();
        resolve(left);
      };
      document.getElementById('btn-leave-room-cancel').onclick = () => answer(false);
      document.getElementById('btn-leave-room-confirm').onclick = () => answer(true);
    });
  }

  /** Drops ?room= (pushState to the bare path, so the whole query string goes). */
  clearRoomQueryParam() {
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    window.history.pushState({}, '', url.pathname);
  }

  leaveRoom() {
    document.body.classList.remove('resizing');
    this.cancelCurrentCountdown();
    this.stopScreeningSyncMonitor();
    this.audio.stopAllPlayback();
    if (this.socket) {
      this.socket.disconnect();
    }
    // A deliberate leave is not a dropped connection: hide any reconnect banner
    // (disconnect() emits no connection_state, so nothing else would clear it).
    const connectionBanner = document.getElementById('connection-banner');
    if (connectionBanner) {
      clearTimeout(this._connectionBannerTimer);
      connectionBanner.style.display = 'none';
      connectionBanner.classList.remove('is-recovered');
    }
    this._connectionLost = '';
    this._connectionOverflowed = false;
    const wasHost = this.isHost();
    const leftCode = this.roomState?.room_id || '';
    const leftScene = this.roomState?.pack?.name || this.roomState?.pack?.id || '';
    this.resetRoomSession();
    this.selectedPackId = null;

    // Reset Header & HUD
    if (this.headerRoomBadge) this.headerRoomBadge.style.display = 'none';
    if (this.btnLeaveRoom) this.btnLeaveRoom.style.display = 'none';
    if (this.studioBreadcrumbs) this.studioBreadcrumbs.style.display = 'none';
    if (this.castActivityBar) this.castActivityBar.style.display = 'none';

    // A guest who joined from a plain browser link has no DubMate of their own
    // to go back to, and the home screen here would list the host's packs. The
    // address becomes /?left=CODE (replacing ?room=, so Back doesn't reopen the room).
    if (!wasHost && !getHomeOrigin()) {
      this.showLeftView(leftCode, leftScene);
      return;
    }
    // Clean URL query parameters (?room=...)
    this.clearRoomQueryParam();
    this.showView('landing');
    this.showToast('You left the room');
  }

  navigateTo(url) {
    window.location.href = url;
  }

  /**
   * Sends a member who is on another host's page back to their own engine.
   * Returns true when it navigated away. A top-level navigation, so it is not
   * subject to CORS, mixed-content or private-network rules.
   */
  goHome() {
    const home = getHomeOrigin();
    if (!home || home === window.location.origin) return false;
    this.navigateTo(`${home}/`);
    return true;
  }

  /** On a host's page, the Studio and Pack Builder links must open the member's own engine. */
  pointHomeLinksAtOwnEngine() {
    const home = getHomeOrigin();
    if (!home || home === window.location.origin) return;
    const links = { 'mode-opt-studio': '/', 'mode-opt-builder': '/builder.html', 'btn-open-builder': '/builder.html' };
    Object.entries(links).forEach(([id, path]) => {
      const el = document.getElementById(id);
      if (el) el.setAttribute('href', `${home}${path}`);
    });
  }

  /**
   * Turns anything thrown -- a backend `detail`, a DOMException, an ffmpeg command
   * array, a bare HTTP status -- into a sentence a person can act on.
   *
   * The house style used to be `showToast(err.message)`, which put things like
   * "Command '['C:\\...\\ffmpeg.exe', '-y', ...]' returned non-zero exit status 1"
   * and "HTTP 500" in front of people who want to dub anime clips. The raw text is
   * still logged, just not shown.
   */
  friendlyError(err, fallback = "Something went wrong. Try again.") {
    const raw = String(err?.message ?? err ?? '').trim();
    if (raw) console.warn('[DubMate] Underlying error:', raw);
    if (!raw) return fallback;

    const known = [
      [/still rendering|409/i,
        "The video is still rendering. Try again when it's ready."],
      [/failed to fetch|networkerror|load failed|err_connection/i,
        "Couldn't reach DubMate. Check your connection and try again."],
      [/timed out|timeout|etimedout/i,
        "That took too long. Try again."],
      [/room not found|no active session|session has ended/i,
        "That session has ended. Start a new room to continue."],
      [/not found|404/i,
        "That file is no longer available. Try creating it again."],
      [/no space|disk full|enospc/i,
        "Your disk is full. Free up some space and try again."],
      [/permission|denied|eacces|not allowed/i,
        "DubMate doesn't have permission to do that. Check that the folder or file isn't read-only."],
      [/zip.?slip|path traversal|compression ratio|zip bomb/i,
        "That pack file looks corrupted or unsafe, so it wasn't imported."],
      [/yt-dlp|requirements_builder|pip install/i,
        "Pack Builder isn't installed. Run the DubMate installer again and tick Pack Builder."],
    ];
    for (const [pattern, message] of known) {
      if (pattern.test(raw)) return message;
    }

    // Machine output must never reach a toast verbatim.
    const isTechnical = /traceback|errno|command '|non-zero exit|exit status|\bHTTP \d{3}\b|[A-Za-z]:\\|\/usr\/|is not valid JSON|<html|\[object |undefined|null/i.test(raw);
    return isTechnical ? fallback : raw;
  }

  showToast(message, options) { showToast(message, options); }

  /**
   * Shows the connection banner while the room is not live.
   *
   * The socket already tracked this state and already reconnected with backoff --
   * it just never told anyone. To the user a dropped connection was a room that
   * had quietly stopped working.
   *
   * Amber while it is trying (with Retry now), red once it has given up (Try again,
   * Leave room). Screen readers hear only the real changes: lost, back, gave up.
   * this._connectionLost is '' while healthy, 'lost' while retrying, 'failed' after.
   */
  renderConnectionState({ state } = {}) {
    if (this.isStaleTab) return; // the reload notice stays up
    const banner = document.getElementById('connection-banner');
    const text = document.getElementById('connection-banner-text');
    if (!banner || !text) return;
    const action = document.getElementById('btn-connection-action');
    const leave = document.getElementById('btn-connection-leave');
    const wasLost = this._connectionLost || '';

    if (state === 'open') {
      this._connectionLost = '';
      banner.classList.remove('is-failed');
      banner.removeAttribute('data-tip');
      this.setConnectionShortForm('');
      if (action) action.hidden = true;
      if (leave) leave.hidden = true;
      if (wasLost) announce(CONNECTION_COPY.back);
      // Only show recovery if the user actually saw a problem (not after the first "Connecting…").
      if (wasLost && banner.style.display === 'flex' && !banner.classList.contains('is-recovered')) {
        banner.classList.add('is-recovered');
        text.innerText = CONNECTION_COPY.back;
        clearTimeout(this._connectionBannerTimer);
        this._connectionBannerTimer = setTimeout(() => {
          banner.style.display = 'none';
          banner.classList.remove('is-recovered');
        }, 2500);
      } else {
        banner.style.display = 'none';
        banner.classList.remove('is-recovered');
      }
      return;
    }

    clearTimeout(this._connectionBannerTimer);
    banner.classList.remove('is-recovered');
    banner.style.display = 'flex';

    if (state === 'failed' || state === 'disconnected') {
      this._connectionLost = 'failed';
      // 'disconnected' means the room was left on purpose: there is nothing to try again.
      const canRetry = state === 'failed';
      const line = canRetry ? CONNECTION_COPY.failed : CONNECTION_COPY.disconnected;
      banner.classList.add('is-failed');
      if (canRetry) banner.setAttribute('data-tip', CONNECTION_COPY.failedTip);
      else banner.removeAttribute('data-tip');
      text.innerText = line;
      this.setConnectionShortForm(canRetry ? CONNECTION_COPY.failedShort : '', `${line} ${CONNECTION_COPY.failedTip}`, { long: true });
      if (action) {
        action.textContent = 'Try again';
        action.hidden = !canRetry;
      }
      if (leave) leave.hidden = false;
      if (wasLost !== 'failed') announce(line);
      return;
    }

    // 'reconnecting', or 'connecting' (the first handshake, or a retry mid-outage).
    banner.classList.remove('is-failed');
    if (leave) leave.hidden = true;
    if (state === 'connecting' && !wasLost) {
      banner.removeAttribute('data-tip');
      text.innerText = CONNECTION_COPY.connecting;
      this.setConnectionShortForm('');
      if (action) action.hidden = true;
      return;
    }
    this._connectionLost = 'lost';
    const line = this._connectionOverflowed ? CONNECTION_COPY.overflow : CONNECTION_COPY.lost;
    banner.setAttribute('data-tip', CONNECTION_COPY.lostTip);
    text.innerText = line;
    this.setConnectionShortForm(CONNECTION_COPY.lostShort, `${line} ${CONNECTION_COPY.lostTip}`, { long: this._connectionOverflowed });
    if (action) {
      action.textContent = 'Retry now';
      action.hidden = false;
    }
    if (!wasLost) announce(CONNECTION_COPY.lost);
  }

  /**
   * The pill's narrow-window wording ('' for none), with the full sentence in its tooltip.
   * style.css swaps it in below 1280px, or below 1440px for a long sentence (long: true),
   * which would otherwise push the header's own buttons out of the window.
   */
  setConnectionShortForm(shortText, tip = '', { long = false } = {}) {
    const banner = document.getElementById('connection-banner');
    const short = banner?.querySelector('.connection-banner-short');
    if (!short) return;
    banner.classList.toggle('has-short', !!shortText);
    banner.classList.toggle('is-long', !!shortText && long);
    short.textContent = shortText;
    if (shortText && tip) short.setAttribute('data-tip', tip);
    else short.removeAttribute('data-tip');
  }

  initModeDropdown() {
    initModeDropdown({
      onStudioClick: (e, closeMenu) => {
        closeMenu();
        if (this.roomState) {
          e.preventDefault();
          this.confirmLeaveRoom();
        }
      },
      onAboutClick: (opener) => this.openAbout(opener),
    });
  }

  /**
   * Strict by default: only the real host. allowDummy also accepts the legacy
   * 'host' placeholder id that rooms restored from disk can carry.
   */
  isHost({ allowDummy = false } = {}) {
    const hostId = this.roomState?.host_id;
    return this.user.id === hostId || (allowDummy && hostId === 'host');
  }

  /**
   * True when this page is served by an engine on this same computer (the desktop
   * app's loopback origin), so renders already land in this user's export folder.
   * False for anyone reaching the engine through a tunnel or LAN address.
   */
  isEngineLocal() {
    return isLoopbackOrigin(window.location.origin);
  }

  /** True when this member has a DubMate of their own (this page's engine or ?home=). */
  hasHomeEngine() {
    return !!getHomeOrigin();
  }
}

mixin(DubMateApp, AudioSetupMethods, ExportMethods, ScreeningMethods, BoothMethods, TakesCardMethods, VoiceRackMethods, MicSyncMethods, MicCardMethods, RoomCheckMethods, PackMethods, LobbyMethods, SessionMethods, PackBuilderInstallMethods, UpdateNoticeMethods, AboutMethods);

// Instantiate on DOM ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    new DubMateApp();
  });
} else {
  new DubMateApp();
}
