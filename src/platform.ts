type AdState = 'loading' | 'opened' | 'rewarded' | 'closed' | 'failed';

interface Bridge {
    initialize: () => Promise<void>;
    platform: {
        sendMessage: (message: string) => unknown;
        on: (event: string, callback: (value: unknown) => void) => void;
        isAudioEnabled?: boolean;
        isPaused?: boolean;
    };
    game: {
        on: (event: string, callback: (value: unknown) => void) => void;
    };
    advertisement: {
        isInterstitialSupported: boolean;
        isRewardedSupported: boolean;
        showInterstitial: (placement?: string) => void;
        showRewarded: (placement?: string) => void;
        on: (event: string, callback: (state: AdState) => void) => void;
    };
}

declare global {
    interface Window {
        bridge?: Bridge;
    }
}

export type PlatformMessage =
    | 'game_ready'
    | 'gameplay_started'
    | 'gameplay_stopped'
    | 'level_started'
    | 'level_completed'
    | 'level_failed';

export interface PlatformHooks {
    /** Called when an ad or the platform takes over the screen: pause gameplay and mute audio. */
    onSuspend: () => void;
    /** Called when control returns to the game. */
    onRestore: () => void;
}

let bridge: Bridge | null = null;
let hooks: PlatformHooks | null = null;
let adPlaying = false;
let platformPaused = false;
let platformMuted = false;
let suspended = false;
let pendingAd: ((rewarded: boolean) => void) | null = null;
let rewardGranted = false;
let openTimeout: number | null = null;

// Some platforms never emit a state when an ad is skipped (e.g. frequency cap),
// so give up waiting if the ad has not opened by then.
const OPEN_TIMEOUT_MS = { interstitial: 5000, rewarded: 10000 };

function clearOpenTimeout(): void {
    if (openTimeout !== null) {
        clearTimeout(openTimeout);
        openTimeout = null;
    }
}

function syncSuspension(): void {
    const shouldSuspend = adPlaying || platformPaused || platformMuted;
    if (shouldSuspend === suspended) return;
    suspended = shouldSuspend;
    if (suspended) hooks?.onSuspend();
    else hooks?.onRestore();
}

function finishAd(rewarded: boolean): void {
    clearOpenTimeout();
    adPlaying = false;
    syncSuspension();
    const resolve = pendingAd;
    pendingAd = null;
    resolve?.(rewarded);
}

function handleAdState(state: AdState, isRewarded: boolean): void {
    switch (state) {
        case 'opened':
            clearOpenTimeout();
            adPlaying = true;
            syncSuspension();
            break;
        case 'rewarded':
            rewardGranted = true;
            break;
        case 'closed':
            finishAd(isRewarded ? rewardGranted : false);
            break;
        case 'failed':
            finishAd(false);
            break;
    }
}

export async function initPlatform(platformHooks: PlatformHooks): Promise<boolean> {
    hooks = platformHooks;
    if (!window.bridge) return false;
    try {
        await window.bridge.initialize();
    } catch (err) {
        console.warn('Playgama Bridge init failed:', err);
        return false;
    }
    bridge = window.bridge;

    bridge.advertisement.on('interstitial_state_changed', state => handleAdState(state, false));
    bridge.advertisement.on('rewarded_state_changed', state => handleAdState(state, true));
    bridge.platform.on('pause_state_changed', paused => {
        platformPaused = Boolean(paused);
        syncSuspension();
    });
    bridge.platform.on('audio_state_changed', enabled => {
        platformMuted = !enabled;
        syncSuspension();
    });
    platformPaused = bridge.platform.isPaused === true;
    platformMuted = bridge.platform.isAudioEnabled === false;
    syncSuspension();
    return true;
}

export function sendPlatformMessage(message: PlatformMessage): void {
    try {
        bridge?.platform.sendMessage(message);
    } catch (err) {
        console.warn(`Playgama message "${message}" failed:`, err);
    }
}

function showAd(kind: 'interstitial' | 'rewarded', placement: string): Promise<boolean> {
    if (!bridge || pendingAd) return Promise.resolve(false);
    const ads = bridge.advertisement;
    const supported = kind === 'interstitial' ? ads.isInterstitialSupported : ads.isRewardedSupported;
    if (!supported) return Promise.resolve(false);

    return new Promise(resolve => {
        pendingAd = resolve;
        rewardGranted = false;
        openTimeout = window.setTimeout(() => {
            openTimeout = null;
            if (!adPlaying) finishAd(false);
        }, OPEN_TIMEOUT_MS[kind]);
        try {
            if (kind === 'interstitial') ads.showInterstitial(placement);
            else ads.showRewarded(placement);
        } catch (err) {
            console.warn(`Playgama ${kind} failed:`, err);
            finishAd(false);
        }
    });
}

/**
 * Shows an interstitial at a natural break. The Bridge enforces the minimum delay
 * between interstitials, so if one is not ready this resolves right away.
 */
export async function showInterstitial(placement: string): Promise<void> {
    await showAd('interstitial', placement);
}

/** Resolves true only when the player watched the rewarded ad to the end. */
export function showRewarded(placement: string): Promise<boolean> {
    return showAd('rewarded', placement);
}

export function isRewardedAvailable(): boolean {
    return Boolean(bridge?.advertisement.isRewardedSupported);
}
