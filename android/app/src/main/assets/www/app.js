/**
 * Game Saham 2D Portrait - Frontend Client Controller
 * Berjalan di Android System WebView dengan TradingNativeBridge
 * atau host QA Java dengan penyimpanan terisolasi.
 */

(function () {
    'use strict';

    // 1. Inisialisasi & Deteksi Lingkungan Bridge
    const isNativeHost = typeof window.TradingNativeBridge !== 'undefined';
    if (!isNativeHost) {
        document.querySelector('.bottom-nav').hidden = true;
        document.querySelector('.context-strip').hidden = true;
        document.querySelector('.app-header').hidden = true;
        const main = document.getElementById('main-content');
        main.replaceChildren();
        const state = document.createElement('section');
        state.className = 'state-panel';
        const title = document.createElement('h1'); title.textContent = 'Permainan belum terhubung';
        const detail = document.createElement('p'); detail.textContent = 'Buka aplikasi Android atau host QA Java untuk memuat progres. Halaman ini tidak membuat saldo dan harga contoh.';
        const retry = document.createElement('button'); retry.className = 'btn-primary'; retry.textContent = 'Coba hubungkan kembali'; retry.onclick = () => location.reload();
        state.append(title, detail, retry); main.append(state);
        return;
    }
    let currentTab = 'beranda';
    let currentAccount = null;
    let selectedInstrument = null;
    let latestSnapshot = null;
    const scrollPositions = {};
    let flowOpener = null;
    function safeUUID() {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
            var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    }
    function generateSafeId(prefix = 'REQ') {
        return `${prefix}-${safeUUID()}`;
    }
    function formatMoney(value, currency = 'IDR', fractionDigits = currency === 'USD' ? 2 : 0) {
        if (value == null || value === '') return 'Belum tersedia';
        const amount=Number(value);
        return Number.isFinite(amount) ? (currency === 'IDR' ? 'Rp' : currency === 'USD' ? 'US$' : currency) + ' ' + amount.toLocaleString('id-ID',{minimumFractionDigits:fractionDigits, maximumFractionDigits:fractionDigits}) : 'Belum tersedia';
    }

    function formatNav(val) {
        if (val == null || val === '') return 'Rp -';
        const num = Number(val);
        if (!Number.isFinite(num)) return 'Rp ' + val;
        return 'Rp ' + num.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    }

    function safeJsonParse(raw, fallback = null) {
        if (!raw || typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : fallback;
        try {
            return JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function parseCleanPrice(val) {
        if (val == null) return 0;
        if (typeof val === 'number') return val;
        let str = String(val).trim().replace(/[^0-9.,]/g, '');
        if (str.includes('.') && str.includes(',')) {
            return parseFloat(str.replace(/\./g, '').replace(',', '.')) || 0;
        }
        if (str.includes('.')) {
            const parts = str.split('.');
            if (parts.length > 1 && parts[parts.length - 1].length === 3) {
                return parseFloat(str.replace(/\./g, '')) || 0;
            }
        }
        return parseFloat(str) || 0;
    }

    let clockSyncRunning = false;
    let clockSyncBlocked = false;
    let nativeCalendarVisible = false;
    const pendingViewReads = new Map();
    function deferViewRead(render, ...args) {
        if (!clockSyncRunning) return false;
        const waiting = pendingViewReads.has(render);
        pendingViewReads.set(render, {args, tab:currentTab, layer:flowPanel});
        if (!waiting) clockSyncPromise.then(() => {
            const requested = pendingViewReads.get(render); pendingViewReads.delete(render);
            if (requested && currentTab === requested.tab && flowPanel === requested.layer) render(...requested.args);
        }, () => pendingViewReads.delete(render));
        return true;
    }
    let isUserScrolling = false;
    let scrollSettledTimer = null;
    let pendingSnapshot = null;
    let lastMacroCheckDate = null;

    function onScrollActivity() {
        isUserScrolling = true;
        clearTimeout(scrollSettledTimer);
        scrollSettledTimer = setTimeout(() => {
            isUserScrolling = false;
            if (pendingSnapshot) {
                pendingSnapshot = null;
                // Read current state: transactions can change cash without advancing game time.
                refreshSnapshot();
            }
        }, 150);
    }
    const bridgeReadCache = new Map();
    const bridge = new Proxy(window.TradingNativeBridge, {
        get(target, method) {
            const native = target[method];
            if (typeof native !== 'function') return native;
            return (...args) => {
                const control = ['beginClockSync', 'getClockSyncStatus', 'saveGame', 'getPendingBackupRecoveryOffer',
                    'confirmBackupRecovery', 'rejectBackupRecovery', 'getPlatformInfo', 'onAppLifecycleChanged',
                    'getNotificationSettings', 'updateNotificationSettings', 'getNotificationHistory', 'requestNotificationPermission',
                    'openNotificationPermissionSettings', 'consumeNotificationDestination', 'openNativeCalendar'].includes(method);
                const read = /^(get|preview|quote|list|can)(?=[A-Z])/.test(method);
                const key = JSON.stringify([method, args]);
                if ((clockSyncRunning || clockSyncBlocked) && !control) {
                    if (read) {
                        if (!bridgeReadCache.has(key)) throw new Error('Data sedang diselaraskan. Coba lagi sebentar.');
                        return bridgeReadCache.get(key);
                    }
                    throw new Error('Transaksi menunggu penyelarasan dan penyimpanan progres.');
                }
                const result = native.apply(target, args);
                if (['startNewGame', 'confirmPrestige', 'confirmBackupRecovery'].includes(method) && safeJsonParse(result)?.success) {
                    bridgeReadCache.clear();
                    try { localStorage.removeItem('game_last_snapshot'); } catch (unavailableCache) {}
                    lastSnapshotCacheAt = -Infinity;
                }
                if (read) {
                    bridgeReadCache.set(key, result);
                    if (bridgeReadCache.size > 200) bridgeReadCache.delete(bridgeReadCache.keys().next().value);
                }
                return result;
            };
        }
    });

    // 2. DOM Elements
    const mockBanner = document.getElementById('mock-banner');
    const headerTitle = document.getElementById('header-title');
    const clockDisplay = document.getElementById('clock-display');
    const sessionDot = document.getElementById('session-dot');
    const sessionLabel = document.getElementById('session-label');
    const modeLabel = document.getElementById('mode-label');

    const views = {
        beranda: document.getElementById('view-beranda'),
        pasar: document.getElementById('view-pasar'),
        aset: document.getElementById('view-aset'),
        firma: document.getElementById('view-firma'),
        keuangan: document.getElementById('view-keuangan'),
        riset: document.getElementById('view-riset')
    };
    document.getElementById('main-content')?.addEventListener('click', event => {
        const button = event.target.closest('[data-keuangan-subtab], [data-firma-subtab]');
        if (button?.dataset.keuanganSubtab) loadKeuanganView(button.dataset.keuanganSubtab);
        else if (button?.dataset.firmaSubtab) loadFirmaView(button.dataset.firmaSubtab);
    });

    // Keberadaan object bridge saja tidak membuktikan Android.
    let scopeLabel = 'Bridge tersedia · identitas host belum terverifikasi';
    let nativeCalendarEnabled = false;
    try {
        const platform = bridge.getPlatformInfo && JSON.parse(bridge.getPlatformInfo());
        nativeCalendarEnabled = platform?.nativeCalendar === true;
        if (platform && platform.nativeHost === true) scopeLabel = 'Android · pasar game';
        else if (platform) scopeLabel = platform.label || 'Host pengujian · bukan Android';
    } catch (error) { console.warn('Identitas host belum dapat dibaca'); }
    mockBanner.hidden = !scopeLabel.includes('QA') && !scopeLabel.includes('FIXTURE');
    mockBanner.textContent = scopeLabel.replaceAll('\u2014', '·');

    // 3. Tab Switching
    document.querySelectorAll('.nav-item').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            switchTab(tab);
        });
    });

    function switchTab(tab) {
        const alias = {
            ringkasan: 'beranda',
            portofolio: 'aset',
            bisnis: 'firma',
            karier: 'firma',
            lainnya: 'riset'
        };
        if (alias[tab]) tab = alias[tab];

        if (!views[tab]) return;
        const changedTab = currentTab !== tab;
        if (tab !== 'beranda') homeLevelPending = false;
        if (changedTab) stopUiMotion();
        if (flowPanel) closeFlow(false, false);
        const main = document.querySelector('.app-scroll');
        scrollPositions[currentTab] = main.scrollTop;
        currentTab = tab;
        headerTitle.textContent = {
            beranda: 'Beranda',
            pasar: 'Pasar',
            aset: 'Portofolio',
            firma: 'Bisnis',
            keuangan: 'Pusat Keuangan',
            riset: 'Lainnya'
        }[tab] || 'Game Saham';

        document.querySelectorAll('.nav-item').forEach(b => {
            const matches = b.dataset.tab === (tab === 'keuangan' ? 'riset' : tab) || b.dataset.tabName === tab;
            b.classList.toggle('active', matches);
            if (matches) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
        });
        Object.keys(views).forEach(key => {
            views[key].classList.toggle('active', key === tab);
        });

        if (tab === 'pasar') loadPasarView();
        if (tab === 'aset') loadAsetView();
        if (tab === 'firma') loadFirmaView();
        if (tab === 'keuangan') loadKeuanganView();
        if (tab === 'riset') loadRisetView();
        if (tab === 'beranda') { refreshSnapshot(); loadHomeMarket(); }
        main.scrollTop = scrollPositions[tab] || 0;
        if (changedTab && tab !== 'beranda') playUiEntrance(views[tab], 140, 0);
    }

    // 4. Data Refreshers & Realtime Sync System
    let preferenceRunId = null;
    let lastKnownLevel = null;
    let lastKnownAchievements = null;
    let homeLevelPending = false;
    let homeMotionNeedsBaseline = true;
    let uiVisibilityVersion = 0;
    let uiAnimations = [];
    const systemReducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    systemReducedMotion.addEventListener('change', stopUiMotion);

    function stopUiMotion() {
        uiAnimations.forEach(animation => animation.cancel());
        uiAnimations = [];
    }

    function playUiMotion(element, keyframes, duration) {
        if (!element?.isConnected || !element.animate || document.hidden || systemReducedMotion.matches
                || document.documentElement.matches('.reduced-motion, .power-save')) return;
        uiAnimations = uiAnimations.filter(animation => {
            if (!animation.effect?.target?.isConnected || animation.effect.target === element) {
                animation.cancel();
                return false;
            }
            return animation.playState === 'running';
        });
        uiAnimations.push(element.animate(keyframes, { duration, easing: 'cubic-bezier(.18,.72,.2,1)' }));
    }

    function playUiEntrance(element, duration = 180, distance = 7) {
        playUiMotion(element, [
            { opacity: .65, transform: distance ? `translateY(${distance}px)` : 'none' },
            { opacity: 1, transform: 'none' }
        ], duration);
    }

    function playUiAccent(element, tone = '--positive', duration = 260) {
        playUiMotion(element, [
            { outline: `2px solid var(${tone})`, outlineOffset: '-2px' },
            { outline: '2px solid transparent', outlineOffset: '-2px' }
        ], duration);
    }

    function highlightOrderStatus(row, status) {
        const tone = { OPEN: '--warning', FILLED: '--positive', CANCELLED: '--negative' }[status];
        if (tone) playUiAccent(row, tone);
    }

    // ponytail: synchronous bridge calls yield one paint for pending feedback; domain and bridge stay shared.
    const paintPendingState = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

    function showHomeLevelCelebration() {
        if (!homeLevelPending || flowPanel || orderModal.classList.contains('active')
                || currentTab !== 'beranda' || nativeCalendarVisible || document.hidden) return;
        homeLevelPending = false;
        playUiMotion(document.getElementById('home-level-celebration'), [
            { opacity: 0 }, { opacity: 1, offset: .24 }, { opacity: 0 }
        ], 650);
        playUiMotion(document.getElementById('header-level-chip'), [
            { transform: 'none' }, { transform: 'translateY(-3px) scale(1.05)', offset: .3 }, { transform: 'none' }
        ], 430);
        playUiMotion(document.querySelector('#home-xp-track > span'), [
            { transform: 'scaleX(.15)' }, { transform: 'scaleX(1)' }
        ], 230);
    }
    let activeDetailStock = null;
    let anchorGameTimestamp = 0;
    let anchorPerfNow = performance.now();
    let anchorRate = 0;
    let clockRunId = null;
    let latestDailySponsor = null;
    let lastKnownSessionLabel = null;
    let clockSyncPromise = null;
    let clockChaseFrom = 0;
    let clockChaseTo = 0;
    let clockChasePerf = 0;
    let clockChaseFrame = 0;
    let lastSnapshotCacheAt = -Infinity;
    let startupPending = true;
    let snapshotIsPresentationOnly = false;
    let cachedPresentationProfile = null;

    function showStartupState(failed = false) {
        let status = document.getElementById('startup-state');
        if (!status) {
            status = node('section', 'notice'); status.id = 'startup-state';
            status.setAttribute('role', 'status'); status.style.cssText = 'margin:0 0 16px;line-height:1.5';
            document.querySelector('main').prepend(status);
        }
        status.replaceChildren(node('strong', '', failed ? 'Perubahan belum dimuat.' : 'Memuat perubahan…'));
        if (failed) {
            if (latestSnapshot) status.append(node('div', '', 'Menampilkan data terakhir.'));
            const retry = node('button', 'btn-secondary', 'Coba lagi');
            retry.style.cssText = 'margin-top:8px;min-height:48px';
            retry.onclick = () => requestClockSync(!document.hidden).then(() => {
                if (!flowPanel) switchTab(currentTab);
            }).catch(() => {});
            status.append(retry);
        } else if (snapshotIsPresentationOnly && latestSnapshot?.clock) {
            status.append(node('div', '', `Data terakhir · ${document.getElementById('home-date')?.textContent || gameDateKey(latestSnapshot.clock.timestamp)} ${latestSnapshot.clock.time}`));
        }
        status.dataset.state = failed ? 'failed' : 'pending';
        if (failed) playUiAccent(status, '--warning');
    }

    function cachePresentationSnapshot(snap) {
        if (performance.now() - lastSnapshotCacheAt < 30000 || !snap.runId || !snap.saveMetadata?.primaryExists) return;
        try {
            localStorage.setItem('game_last_snapshot', JSON.stringify({format:1, runId:snap.runId,
                gameMode:snap.gameMode, rulesVersion:snap.rulesVersion, gameTimestamp:snap.clock.timestamp,
                committedAt:snap.saveMetadata.primaryLastModified, snapshot:snap,
                profile:preferenceRunId === snap.runId ? cachedPresentationProfile : null}));
            lastSnapshotCacheAt = performance.now();
        } catch (unavailableCache) { /* Presentation cache is optional; domain save owns progress. */ }
    }

    let recoveryOfferVisible = false;
    let recoveryOfferRejected = false;
    function showPendingBackupRecovery() {
        if (recoveryOfferVisible || recoveryOfferRejected || !bridge.getPendingBackupRecoveryOffer) return;
        try {
            const result = JSON.parse(bridge.getPendingBackupRecoveryOffer());
            if (!result.offerAvailable || !result.offer) return;
            recoveryOfferVisible = true;
            const panel = showFlow('Pemulihan save diperlukan', true);
            playUiEntrance(panel, 180, 0);
            const when = new Date(result.offer.backupLastModified).toLocaleString('id-ID');
            flowText(panel, 'Save utama rusak', `Cadangan terakhir: ${when}. Pemulihan dapat menghilangkan progres setelah waktu tersebut.`);
            const status = node('p'); status.setAttribute('role', 'alert'); panel.append(status);
            flowButton(panel, 'Pulihkan cadangan', () => {
                try {
                    const restored = JSON.parse(bridge.confirmBackupRecovery());
                    if (!restored.success) throw new Error(restored.message || restored.error || 'Pemulihan gagal');
                    recoveryOfferVisible = false; closeFlow(true);
                    requestClockSync(true).catch(() => {});
                } catch (error) { status.textContent = error.message; playUiAccent(status, '--negative'); }
            });
            flowButton(panel, 'Jangan pulihkan', () => {
                try {
                    const rejected = JSON.parse(bridge.rejectBackupRecovery());
                    if (!rejected.success) throw new Error(rejected.message || 'Pilihan gagal disimpan');
                    recoveryOfferVisible = false; recoveryOfferRejected = true;
                    panel.replaceChildren(node('h2', '', 'Pemulihan ditunda'), node('p', '', 'Save utama dan cadangan tetap dipertahankan. Tutup aplikasi untuk meninjau pilihan pemulihan.'));
                } catch (error) { status.textContent = error.message; }
            });
        } catch (error) { console.error('Penawaran pemulihan tidak dapat dimuat', error); }
    }

    function requestClockSync(foreground = !document.hidden, isManual = false) {
        if (!bridge.beginClockSync) return Promise.resolve();
        if (clockSyncRunning) { bridge.beginClockSync(foreground); return clockSyncPromise; }
        clockChaseFrom = clockChaseTo = presentedGameTimestamp();
        clockChasePerf = performance.now();
        clockSyncRunning = true;
        clockSyncBlocked = true;
        flowPanel?.updateIssuerWatchState?.();
        if (startupPending) showStartupState();
        if (clockDisplay) clockDisplay.setAttribute('aria-busy', 'true');
        cancelAnimationFrame(clockChaseFrame);
        const draw = () => {
            renderFlowingClock();
            if (clockSyncRunning && !document.hidden) clockChaseFrame = requestAnimationFrame(draw);
        };
        draw();
        clockSyncPromise = new Promise((resolve, reject) => {
            function finish(error, snap, snapshotCommitted = false) {
                const displayedTimestamp = presentedGameTimestamp();
                clockSyncRunning = false;
                cancelAnimationFrame(clockChaseFrame);
                if (clockDisplay) clockDisplay.removeAttribute('aria-busy');
                if (error) {
                    flowPanel?.updateIssuerWatchState?.();
                    anchorGameTimestamp = displayedTimestamp || anchorGameTimestamp;
                    anchorPerfNow = performance.now();
                    anchorRate = 0;
                    if (startupPending) showStartupState(true);
                    else window.showNativeSaveFailure?.();
                    showPendingBackupRecovery();
                    reject(error);
                    return;
                }
                clockSyncBlocked = false;
                flowPanel?.updateIssuerWatchState?.();
                window.clearNativeSaveFailure?.();
                if (snap) {
                    const domainTimestamp = Number(snap.clock?.timestamp) || clockChaseTo;
                    anchorGameTimestamp = !snapshotIsPresentationOnly && clockRunId === snap.runId ? Math.max(domainTimestamp, displayedTimestamp) : domainTimestamp;
                    anchorPerfNow = performance.now();
                    anchorRate = Number(snap.clock?.rate) || 48;
                    if (isUserScrolling) {
                        pendingSnapshot = true;
                    } else {
                        refreshSnapshot(snap);
                    }
                    if (snapshotCommitted) cachePresentationSnapshot(snap);
                }
                const firstSuccessfulSync = startupPending;
                startupPending = false;
                document.getElementById('startup-state')?.remove();
                if (firstSuccessfulSync && snap && latestSnapshot === snap && !snap.recoveryRequired && !snap.financialWritesBlocked
                        && currentTab === 'beranda' && !flowPanel && !snapshotIsPresentationOnly) {
                    playUiAccent(document.getElementById('home-date'));
                }
                refreshNotificationSettingsView?.();
                try { updateEarningsAtBoundary(snap); } catch (error) { console.warn('Laporan belum diperbarui:', error.message); }
                openPendingNotificationDestination();
                resolve(snap);
                if (firstSuccessfulSync) checkAndShowAbsenceReport();
            }
            function poll() {
                try {
                    const state = JSON.parse(bridge.getClockSyncStatus());
                    if (state.status === 'PENDING') {
                        const progress = state.progress;
                        if (progress && Number.isFinite(Number(progress.currentGameTimestamp))) {
                            clockChaseFrom = presentedGameTimestamp() || Number(progress.fromGameTimestamp) || Number(progress.currentGameTimestamp);
                            clockChaseTo = Math.max(clockChaseFrom, Number(progress.currentGameTimestamp));
                            clockChasePerf = performance.now();
                            renderFlowingClock();
                        }
                        setTimeout(poll, 100);
                        return;
                    }
                    if (state.success === false || state.status !== 'COMPLETED')
                        throw new Error(state.message || 'Progres belum dapat diselaraskan.');
                    if (!state.snapshot || typeof state.snapshot !== 'object')
                        throw new Error('Snapshot permainan belum tersedia.');
                    finish(null, state.snapshot, state.snapshotCommitted === true);
                } catch (error) { finish(error); }
            }
            try { bridge.beginClockSync(foreground); poll(); }
            catch (error) { finish(error); }
        });
        return clockSyncPromise;
    }

    function presentedGameTimestamp() {
        const elapsedRealMs = performance.now() - anchorPerfNow;
        const reducedMotion = document.documentElement.classList.contains('reduced-motion')
                || latestSnapshot?.playerProfile?.preferences?.reducedMotion
                || matchMedia('(prefers-reduced-motion: reduce)').matches;
        const chaseFraction = reducedMotion ? 1 : Math.min(1, Math.max(0, performance.now() - clockChasePerf) / 100);
        return clockSyncRunning
                ? clockChaseFrom + (clockChaseTo - clockChaseFrom) * chaseFraction
                : anchorGameTimestamp + elapsedRealMs * anchorRate;
    }

    function gameDateKey(timestamp) {
        return new Date(Number(timestamp) + 7 * 3600000).toISOString().slice(0, 10);
    }

    let flowingCalendarDay = null;
    let flowingCalendarLabel = '';
    function renderFlowingClock() {
        if ((!anchorGameTimestamp && !clockChaseTo) || document.hidden) return;
        const currentSimMs = presentedGameTimestamp();
        // Waktu game dihitung dalam offset WIB (UTC+7)
        const date = new Date(currentSimMs + 7 * 3600000);
        const hours = String(date.getUTCHours()).padStart(2, '0');
        const mins = String(date.getUTCMinutes()).padStart(2, '0');
        if (clockDisplay) {
            const timeStr = `${hours}:${mins} WIB`;
            if (clockDisplay.textContent !== timeStr) {
                clockDisplay.textContent = timeStr;
            }
        }

        if (currentSimMs > 0) {
            const dateEl = document.getElementById('home-date');
            const base = Number(latestSnapshot?.clock?.timestamp) || currentSimMs;
            const calendarDay = Math.floor((currentSimMs + 7*3600000) / 86400000);
            const daysAdvanced = calendarDay - Math.floor((base + 7*3600000) / 86400000);
            const day = Number(latestSnapshot?.career?.days);
            if (flowingCalendarDay !== calendarDay) {
                flowingCalendarLabel = new Date(currentSimMs).toLocaleDateString('id-ID', {timeZone:'Asia/Jakarta', day:'2-digit', month:'long', year:'numeric'});
                flowingCalendarDay = calendarDay;
            }
            const dateText = (Number.isFinite(day) ? 'Hari ' + (day + daysAdvanced) + ' · ' : '') + flowingCalendarLabel;
            if (dateEl && dateEl.textContent !== dateText) dateEl.textContent = dateText;
        }

        // A08: Pintasan waktu dinonaktifkan sesuai keputusan dunia bursa berjalan otomatis 48x
        const btnSkip = document.getElementById('btn-skip-break');
        if (btnSkip && btnSkip.style.display !== 'none') {
            btnSkip.style.display = 'none';
        }
    }

    // =========================================================================
    let bgmAudio = null;
    let bgmPlaying = false;
    let bgmChanging = false;

    function showBgmState() {
        const button = document.getElementById('btn-toggle-bgm');
        if (!button) return;
        button.textContent = bgmPlaying ? '🎵 Musik: ON' : '🎵 Musik';
        button.style.borderColor = bgmPlaying ? 'var(--positive)' : 'var(--border)';
        button.style.color = bgmPlaying ? 'var(--positive)' : '';
        button.disabled = bgmChanging;
        button.setAttribute('aria-pressed', String(bgmPlaying));
    }

    async function toggleBgm() {
        if (bgmChanging) return;
        bgmChanging = true;
        showBgmState();
        try {
            if (!bgmAudio) {
                bgmAudio = document.createElement('audio');
                bgmAudio.src = 'audio/lounge.m4a';
                bgmAudio.loop = true;
                bgmAudio.volume = 0.45;
                bgmAudio.preload = 'none';
                bgmAudio.hidden = true;
                document.body.append(bgmAudio);
            }
            if (bgmPlaying) {
                bgmAudio.pause();
                bgmPlaying = false;
                showGameToast('info', 'Musik Disenyapkan', 'Backsound dijeda.');
            } else {
                await bgmAudio.play();
                bgmPlaying = true;
                showGameToast('success', 'Backsound Aktif', 'Musik santai bursa diputar di latar belakang.');
            }
        } catch (error) {
            bgmPlaying = false;
            bgmAudio?.pause();
            console.warn('Musik belum dapat diputar', error);
        } finally {
            bgmChanging = false;
            showBgmState();
        }
    }
    document.getElementById('btn-toggle-bgm')?.addEventListener('click', toggleBgm);
    document.addEventListener('visibilitychange', async () => {
        if (!bgmAudio) return;
        if (document.hidden) bgmAudio.pause();
        else if (bgmPlaying) {
            try { await bgmAudio.play(); }
            catch (error) { bgmPlaying = false; showBgmState(); }
        }
    });
    window.addEventListener('pagehide', () => bgmAudio?.pause());

    let newsRealHighWater = 0;
    let newsRealPerfAnchor = performance.now();

    function newsEffectLabel(news) {
        if (news.effectStatus === 'NOT_APPLICABLE_REPLAY') return 'Tidak berlaku pada replay';
        if (news.effectStatus === 'SCHEDULED') {
            const gameNow = anchorGameTimestamp + Math.max(0, performance.now() - anchorPerfNow) * anchorRate;
            const remaining = Math.max(0, Number(news.publishedAt) - gameNow);
            if (!Number.isFinite(remaining)) return news.countdownLabel || 'Terjadwal';
            const minutes = Math.ceil(remaining / 60000);
            return minutes ? `Rilis dalam ${Math.floor(minutes / 60)}j ${minutes % 60}m (waktu game)` : 'Menunggu konfirmasi rilis';
        }
        const ends = Number(news.effectEndsRealAt);
        const asOf = Number(news.effectAsOfRealAt);
        if (!Number.isFinite(ends) || ends < 0 || !Number.isFinite(asOf)) return 'Waktu pengaruh belum tersedia';
        const perf = performance.now();
        newsRealHighWater = Math.max(asOf, Date.now(), newsRealHighWater + Math.max(0, perf - newsRealPerfAnchor));
        newsRealPerfAnchor = perf;
        const remaining = Math.max(0, ends - newsRealHighWater);
        if (remaining === 0) return 'Berakhir';
        const minutes = Math.ceil(remaining / 60000);
        const hours = Math.floor(minutes / 60);
        return `Aktif · sisa ${hours ? hours + 'j ' : ''}${minutes % 60}m nyata`;
    }

    const visibleNews = new Map();
    let homeNewsSignature = '';

    function rememberNews(news) {
        news.forEach(article => visibleNews.set(article.id, article));
    }
    function newsEffectNode(news, className = '') {
        visibleNews.set(news.id, news);
        const label = node('span', className, newsEffectLabel(news));
        label.dataset.newsEffectId = news.id;
        return label;
    }
    function updateNewsEffects() {
        if (document.hidden) return;
        document.querySelectorAll('[data-news-effect-id]').forEach(label => {
            const news = visibleNews.get(label.dataset.newsEffectId);
            if (news) {
                const text = newsEffectLabel(news);
                if (label.textContent !== text) label.textContent = text;
            }
        });
    }
    function appendNewsTiming(panel, news) {
        const grid = node('div', 'news-timing-grid');
        const appendCell = (label, valueNode) => {
            const cell = node('div', 'timing-cell');
            cell.append(node('small', '', label), valueNode);
            grid.append(cell);
        };
        appendCell('Status pengaruh', newsEffectNode(news, 'change-pill'));
        appendCell('Durasi nyata', node('strong', '', Number.isFinite(Number(news.effectDurationRealMs)) ? `${Number(news.effectDurationRealMs) / 60000} menit` : 'Belum tersedia'));
        appendCell('Perkiraan dampak', node('strong', '', `${news.direction || 'NETRAL'}${news.estimatedRange ? ' · ' + news.estimatedRange : ''}`));
        for (const [key, label] of [['effectStartsRealAt', 'Mulai nyata (WIB)'], ['effectEndsRealAt', 'Berakhir nyata (WIB)']]) {
            appendCell(label, node('strong', '', Number(news[key]) >= 0 ? new Date(Number(news[key])).toLocaleString('id-ID', {timeZone: 'Asia/Jakarta'}) : 'Belum tersedia'));
        }
        panel.append(grid);
    }
    function openNewsDetail(news, returnTo = null) {
        if (news.releaseId) { earningsOpenArticle(news, returnTo); return; }
        const detail = showFlow('Kabar & Dampak Pasar');
        playUiEntrance(detail, 160, 0);
        if (returnTo) {
            detail.newsReturn = returnTo;
        }
        let current;
        try {
            const feed = bridgeResult('getResearchFeed');
            current = (feed.news || []).find(article => article.id === news.id);
            if (!current) throw new Error('Berita ini tidak tersedia untuk akses atau level Anda saat ini.');
            visibleNews.set(current.id, current);
        } catch (error) { flowText(detail, 'Berita belum dapat dibuka', error.message); return; }
        detail.append(node('h2', '', current.headline));
        appendNewsTiming(detail, current);
        flowText(detail, 'Kategori & Sektor', `${current.categoryLabel || 'Pasar'} · ${current.affectedSector || 'Umum'}`);
        if (current.relatedTicker) flowText(detail, 'Emiten terkait', current.relatedTicker);
        if (current.confidence) flowText(detail, 'Keyakinan', current.confidence);
        flowText(detail, 'Publikasi (waktu game)', current.countdownLabel || 'Terjadwal');
        detail.append(node('p', 'article-copy', current.content));
        if (current.isPublished && bridge.recordResearchRead) bridge.recordResearchRead(current.id);
    }

    let cachedClaimSponsorBtn = null;
    let cachedQaSponsor = null;
    let sponsorClaimPending = false;
    function updateSponsorCountdown() {
        if (sponsorClaimPending) return;
        if (!cachedClaimSponsorBtn) cachedClaimSponsorBtn = document.getElementById('btn-claim-sponsor');
        if (!cachedQaSponsor) cachedQaSponsor = document.getElementById('btn-qa-sponsor');
        const qaSponsor = cachedQaSponsor;
        if (!latestDailySponsor) return;
        let unavailable = '';
        if (latestDailySponsor.alreadyClaimed || !latestDailySponsor.eligible) {
            const nextMs = latestDailySponsor.nextClaimAt;
            if (!Number.isFinite(nextMs)) unavailable = 'Waktu klaim belum tersedia';
            else {
                const seconds = Math.max(0, Math.ceil((nextMs - Date.now()) / 1000));
                if (seconds > 0) {
                    const pad = n => String(n).padStart(2, '0');
                    unavailable = `Klaim berikutnya ${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
                }
            }
        }
        const amount = latestDailySponsor.grantAmountFormatted;
        const claimLabel = amount ? `Klaim ${amount}` : 'Klaim bantuan sponsor';
        for (const button of [cachedClaimSponsorBtn, document.getElementById('btn-sponsor-modal-claim')]) {
            if (!button) continue;
            button.disabled = Boolean(unavailable);
            button.textContent = unavailable || claimLabel;
        }
        if (qaSponsor) {
            qaSponsor.disabled = Boolean(unavailable);
            qaSponsor.setAttribute('aria-label', unavailable || claimLabel);
        }
        const pill = document.querySelector('#home-sponsor-card .change-pill');
        if (pill && amount) pill.textContent = '+' + amount;
        const modalAmount = document.getElementById('sponsor-modal-amount');
        if (modalAmount && amount) modalAmount.textContent = amount;
        const streak = document.getElementById('sponsor-modal-streak');
        if (streak) streak.textContent = latestDailySponsor.streakCount + (latestDailySponsor.streakBroken ? ' hari game · rentetan terputus' : ' hari game');
    }
    let activeReceiptRequestId = null;
    let activeDetailPositionInstrumentId = null;
    const activeToastKeys = new Set();
    // Bounded in-memory session LRU cache for deduplicating repeated callbacks within the active session (capacity 500)
    const settledEventKeys = new Set();
    const toastNotificationHistory = [];
    window.getToastHistory = () => toastNotificationHistory.slice();
    const toastQueue = [];

    function processToastQueue() {
        const container = document.getElementById('toast-container');
        if (!container || toastQueue.length === 0) return;
        while (container.children.length < 1 && toastQueue.length > 0) {
            // Priority queue: critical messages (error/alert) take precedence over info/success
            let idx = toastQueue.findIndex(t => t.isCritical);
            if (idx === -1) idx = 0;
            const [next] = toastQueue.splice(idx, 1);
            renderToast(next.type, next.title, next.message);
        }
    }

    function renderToast(type, title, message) {
        const container = document.getElementById('toast-container');
        if (!container) return;
        const isIncomingCritical = type === 'error' || type === 'alert';
        const toast = document.createElement('div');
        toast.className = `game-toast ${type || 'info'}`;
        toast.setAttribute('role', isIncomingCritical ? 'alert' : 'status');
        const icon = node('div', 'toast-icon', type === 'success' || type === 'achievement' ? '✓' : 'i');
        icon.setAttribute('aria-hidden', 'true');
        const body = node('div', 'toast-body'); body.append(node('strong', '', title), node('small', '', message));
        const dismiss = node('button', 'toast-dismiss', '×'); dismiss.setAttribute('aria-label', 'Tutup pemberitahuan');
        const removeToast = () => {
            if (!toast.isConnected) return;
            toast.classList.remove('visible');
            setTimeout(() => {
                toast.remove();
                processToastQueue();
            }, 250);
        };
        dismiss.onclick = removeToast;
        toast.append(icon, body, dismiss);
        container.appendChild(toast);
        requestAnimationFrame(() => toast.classList.add('visible'));

        // Non-critical toasts auto-dismiss after 2600ms. Critical toasts stay until dismissed by player!
        if (!isIncomingCritical) {
            setTimeout(removeToast, 2600);
        }
    }

    // K-018: Tracking in-flight collection intents so retries after lost response reuse requestId & recover receipt
    const pendingCollectionIntents = new Map(); // key: (buy ? 'BUY:' : 'SELL:') + itemId -> { requestId, expectedPrice }

    function loadPersistedCollectionIntents() {
        try {
            const raw = (typeof sessionStorage !== 'undefined') ? sessionStorage.getItem('game_pending_col_intents') : null;
            if (raw) {
                const parsed = JSON.parse(raw);
                for (const [k, v] of Object.entries(parsed)) {
                    pendingCollectionIntents.set(k, v);
                }
            }
        } catch(e) {}
    }
    loadPersistedCollectionIntents();

    function persistCollectionIntents() {
        try {
            if (typeof sessionStorage !== 'undefined') {
                const obj = {};
                for (const [k, v] of pendingCollectionIntents.entries()) {
                    obj[k] = v;
                }
                sessionStorage.setItem('game_pending_col_intents', JSON.stringify(obj));
            }
        } catch(e) {}
    }

    function getOrCreateCollectionRequestId(itemId, buy, expectedPrice) {
        const key = (buy ? 'BUY:' : 'SELL:') + itemId;
        const existing = pendingCollectionIntents.get(key);
        if (existing && existing.expectedPrice === expectedPrice) {
            return existing.requestId;
        }
        const requestId = 'COL-' + (buy ? 'BUY' : 'SELL') + '-' + itemId + '-' + Date.now();
        pendingCollectionIntents.set(key, { requestId, expectedPrice, itemId, buy });
        persistCollectionIntents();
        return requestId;
    }

    function clearCollectionIntent(itemId, buy) {
        const key = (buy ? 'BUY:' : 'SELL:') + itemId;
        pendingCollectionIntents.delete(key);
        persistCollectionIntents();
    }

    function checkAndRecoverPendingCollectionIntent(item) {
        if (!item || !bridge.transactCollection) return;
        const buyKey = 'BUY:' + item.id;
        const sellKey = 'SELL:' + item.id;
        const isOwned = Boolean(item.isOwned || item.owned);
        if (isOwned && pendingCollectionIntents.has(buyKey)) {
            const intent = pendingCollectionIntents.get(buyKey);
            try {
                const req = { requestId: intent.requestId, itemId: item.id, buy: true, expectedPrice: intent.expectedPrice };
                const res = JSON.parse(bridge.transactCollection(JSON.stringify(req)));
                if (res && res.success) {
                    clearCollectionIntent(item.id, true);
                    const transAmount = res.amount ? formatMoney(res.amount) : formatMoney(intent.expectedPrice);
                    showGameToast('success', 'Pembelian Dipulihkan!', `${item.name} berhasil dibeli seharga ${transAmount}. Status telah dikonfirmasi dari receipt domain.`);
                    return res;
                }
            } catch(e) {}
        }
        if (!isOwned && pendingCollectionIntents.has(sellKey)) {
            const intent = pendingCollectionIntents.get(sellKey);
            try {
                const req = { requestId: intent.requestId, itemId: item.id, buy: false, expectedPrice: intent.expectedPrice };
                const res = JSON.parse(bridge.transactCollection(JSON.stringify(req)));
                if (res && res.success) {
                    clearCollectionIntent(item.id, false);
                    const transAmount = res.amount ? formatMoney(res.amount) : formatMoney(intent.expectedPrice);
                    showGameToast('success', 'Penjualan Dipulihkan!', `${item.name} berhasil dijual seharga ${transAmount}. Status telah dikonfirmasi dari receipt domain.`);
                    return res;
                }
            } catch(e) {}
        }
    }

    function showGameToast(type, title, message, dedupeKey) {
        if (dedupeKey) {
            if (settledEventKeys.has(dedupeKey)) return;
            settledEventKeys.add(dedupeKey);
            if (settledEventKeys.size > 500) {
                const oldest = settledEventKeys.values().next().value;
                settledEventKeys.delete(oldest);
            }
        } else {
            const key = title + ':' + message;
            if (activeToastKeys.has(key)) return;
            activeToastKeys.add(key);
            setTimeout(() => { activeToastKeys.delete(key); }, 5000);
        }

        // Bounded notification history (inbox) for recovery trail
        toastNotificationHistory.push({ type: type || 'info', title, message, dedupeKey: dedupeKey || null, timestamp: Date.now() });
        if (toastNotificationHistory.length > 50) toastNotificationHistory.shift();

        const container = document.getElementById('toast-container');
        if (!container) return;

        const isIncomingCritical = type === 'error' || type === 'alert';

        if (container.children.length >= 1) {
            // Priority eviction: evict oldest non-alert/non-error toast first
            let evictCandidate = null;
            for (let i = 0; i < container.children.length; i++) {
                const child = container.children[i];
                if (!child.classList.contains('error') && !child.classList.contains('alert')) {
                    evictCandidate = child;
                    break;
                }
            }
            if (evictCandidate) {
                evictCandidate.remove();
                renderToast(type, title, message);
                return;
            } else {
                // The active slot contains a critical message.
                // Critical protection: NEVER evict an active critical toast!
                // Queue the incoming toast in toastQueue so it is shown when one is dismissed
                toastQueue.push({ type, title, message, isCritical: isIncomingCritical });
                if (toastQueue.length > 20) toastQueue.shift();
                return;
            }
        }

        renderToast(type, title, message);
    }
    window.showGameToast = showGameToast;

    const playerThemes = {
        STOCKBIT_DARK: 'Stockbit Gelap',
        STOCKBIT_LIGHT: 'Stockbit Terang',
        EMAS_KLASIK: 'Emas Klasik',
        MIDNIGHT_NEON: 'Midnight Neon'
    };

    function applyPlayerPreferences(preferences) {
        document.documentElement.style.fontSize = ''; // Mengikuti skala teks sistem perangkat bawaan (A12)
        document.documentElement.classList.toggle('high-contrast', preferences.highContrast === true);
        document.documentElement.classList.toggle('reduced-motion', preferences.reducedMotion === true);
        if (preferences.reducedMotion === true) stopUiMotion();
        const theme = String(preferences.theme || '').toUpperCase();
        const themeKey = Object.hasOwn(playerThemes, theme) ? theme : 'STOCKBIT_DARK';
        document.documentElement.dataset.theme = themeKey.toLowerCase().replace('_', '-');
    }
    function persistPlayerPreferences(patch) {
        const profile=bridgeResult('getPlayerProfile');
        const preferences=Object.assign({},profile.preferences || {},patch);
        const result=bridgeResult('updatePlayerProfile',JSON.stringify({playerName:profile.playerName,preferences}));
        applyPlayerPreferences(result.preferences || preferences);
        return result;
    }
    function refreshSnapshot(providedSnap, presentationOnly = false) {
        if (clockSyncRunning && !providedSnap) return;
        if (!snapshotIsPresentationOnly && providedSnap && latestSnapshot?.clock?.timestamp && providedSnap.clock?.timestamp) {
            if (Number(providedSnap.clock.timestamp) < Number(latestSnapshot.clock.timestamp) && providedSnap.runId === latestSnapshot.runId) {
                return; // Stale snapshot rejection: snapshot lama tidak boleh menimpa yang baru
            }
        }
        try {
            const snap = providedSnap || (bridge.getSnapshot ? JSON.parse(bridge.getSnapshot()) : null);
            if (!snap) return;
            if (snap.success === false || snap.error) throw new Error(snap.message || snap.error || 'Progres tidak dapat dimuat');
            pendingSnapshot = null;
            document.getElementById('snapshot-status')?.remove();
            const wasPresentationOnly = snapshotIsPresentationOnly;
            snapshotIsPresentationOnly = presentationOnly;
            latestSnapshot = snap;
            if (!presentationOnly) updateMarginCallNotice(snap.marginCall);
            if (snap.runId && preferenceRunId !== snap.runId) {
                const profile = (presentationOnly || clockSyncBlocked)
                        ? cachedPresentationProfile
                        : (bridge.getPlayerProfile ? JSON.parse(bridge.getPlayerProfile()) : null);
                if (profile && profile.success !== false) {
                    renderHeaderAvatar(profile);
                    if (profile.preferences) applyPlayerPreferences(profile.preferences);
                    if (!presentationOnly && !clockSyncBlocked) { preferenceRunId=snap.runId; cachedPresentationProfile=profile; }
                }
            }
            document.getElementById('home-career-state').textContent = snap.career
                ? `${snap.career.title} · Reputasi ${snap.career.reputation}/100`
                : 'Progres karier domain belum tersedia pada pratinjau ini.';
            if (snap.recoveryRequired) {
                currentAccount = null;
                if (!flowPanel || flowPanel.getAttribute('aria-label') !== 'Pemulihan save diperlukan') {
                    const panel = showFlow('Pemulihan save diperlukan', true);
                    panel.querySelector('button').remove();
                    flowText(panel, 'Status', 'Data sesi permainan belum dapat dimuat.');
                    flowText(panel, 'Petunjuk', 'Berkas cadangan tersimpan aman. Tekan tombol di bawah untuk memuat cadangan valid terakhir.');
                    flowButton(panel, 'Coba muat kembali', () => {
                        const result = JSON.parse(bridge.loadGame());
                        if (result.success) { closeFlow(true); refreshSnapshot(); }
                        else flowText(panel, 'Belum pulih', 'Salinan valid belum dapat dimuat. Berkas tetap dipertahankan.');
                    });
                }
                return;
            }

            if (snap.clock) {
                const presenterNow = performance.now();
                const sameRun = clockRunId === snap.runId;
                if (!sameRun) {
                    newsRealHighWater = 0;
                    newsRealPerfAnchor = presenterNow;
                    visibleNews.clear();
                    homeNewsSignature = '';
                    lastMacroCheckDate = null;
                    lastKnownLevel = null;
                    lastKnownAchievements = null;
                    homeLevelPending = false;
                    homeMotionNeedsBaseline = true;
                    stopUiMotion();
                    lastKnownSessionLabel = null;
                    bridgeReadCache.clear();
                }
                const displayedTimestamp = presentedGameTimestamp();
                const domainTimestamp = Number(snap.clock.timestamp) || anchorGameTimestamp;
                anchorGameTimestamp = sameRun && !wasPresentationOnly && !snap.clock.isPaused ? Math.max(domainTimestamp, displayedTimestamp) : domainTimestamp;
                clockRunId = snap.runId;
                anchorPerfNow = presenterNow;
                anchorRate = presentationOnly || snap.clock.isPaused ? 0 : (Number.isFinite(Number(snap.clock.rate)) ? Number(snap.clock.rate) : 0);
                if (clockDisplay) clockDisplay.textContent = snap.clock.time;
                if (sessionLabel) sessionLabel.textContent = snap.clock.sessionLabel;
                if (sessionDot) sessionDot.className = 'status-dot ' + (snap.clock.isTradingOpen ? 'open' : 'halt');
                if (lastKnownSessionLabel !== null && snap.clock.sessionLabel && lastKnownSessionLabel !== snap.clock.sessionLabel) {
                    showGameToast('info', 'Sesi Bursa Berganti', `Sesi pasar kini beralih ke ${snap.clock.sessionLabel}.`, 'SESSION_CHANGE:' + snap.clock.sessionLabel + ':' + (snap.clock.date || ''));
                }
                lastKnownSessionLabel = snap.clock.sessionLabel;
                renderFlowingClock();
            }
            if (!presentationOnly && snap.offlineCatchupReport && snap.offlineCatchupReport.timestamp) {
                const catchupTs = snap.offlineCatchupReport.timestamp;
                const pnl = snap.offlineCatchupReport.pnl || 'Rp 0';
                if (pnl !== 'Rp 0' && pnl !== 'Rp0') {
                    showGameToast('info', 'Penyelarasan Waktu Offline', `Simulasi mengejar waktu offline. Perubahan nilai: ${pnl}.`, 'OFFLINE_CATCHUP:' + catchupTs);
                }
            }
            if (snap.dailySponsor) {
                latestDailySponsor = snap.dailySponsor;
                updateSponsorCountdown();
            }
            if (snap.gameModeLabel) {
                modeLabel.textContent = snap.gameModeLabel;
            }
            if (snap.personalAccount) {
                const activeAccount = snap.tradingAccounts?.find(account => account.id === currentAccount?.id);
                currentAccount = activeAccount || { ...snap.personalAccount, type: 'PERSONAL' };
                const idrCash = snap.personalAccount.cash.IDR;
                document.getElementById('home-net-worth').textContent = snap.personalAccount.netWorth || idrCash.total;
                document.getElementById('home-total-cash').textContent = idrCash.total;
                document.getElementById('home-avail-cash').textContent = idrCash.available;
                document.getElementById('home-reserved-cash').textContent = idrCash.reserved;

                const wealthEl = document.getElementById('header-net-worth');
                if (wealthEl) {
                    wealthEl.textContent = idrCash.available;
                }

                const liabEl = document.getElementById('home-liabilities');
                if (liabEl) {
                    liabEl.textContent = snap.personalAccount.loanDebt || 'Belum tersedia';
                    liabEl.style.color = Number(snap.personalAccount.loanDebtRaw) > 0 ? 'var(--negative)' : 'var(--text-muted)';
                }
            }

            // SINTESA MODUL 5: Status Siklus Makroekonomi (hanya diperiksa bila tanggal berubah / belum terisi)
            if (!presentationOnly && bridge.getMacroAndSynthesisState && (lastMacroCheckDate !== snap.clock?.date || !document.getElementById('macro-badge')?.textContent)) {
                try {
                    const macro = JSON.parse(bridge.getMacroAndSynthesisState());
                    lastMacroCheckDate = snap.clock?.date;
                    const mBadge = document.getElementById('macro-badge');
                    if (mBadge && macro.macroIndex != null) {
                        const idx = macro.macroIndex;
                        let label = `Makro Lv.${idx}`;
                        let cls = 'neutral';
                        if (idx <= 3) {
                            label = `Resesi (Lv.${idx})`;
                            cls = 'neg';
                        } else if (idx >= 7) {
                            label = `Booming (Lv.${idx})`;
                            cls = 'pos';
                        } else {
                            label = `Normal (Lv.${idx})`;
                            cls = 'neutral';
                        }
                        mBadge.textContent = label;
                        mBadge.className = `m-tag ${cls}`;
                        mBadge.title = `Siklus: ${macro.macroLabel} · Bunga Deposito ${Number(macro.depositRateAnnual).toFixed(2)}% · Pinjaman ${Number(macro.loanRateAnnual).toFixed(2)}%`;
                    }
                } catch(e) {}
            }

            if (snap.playerProgress) {
                const level = Number(snap.playerProgress.level);
                const freshProgress = !presentationOnly && !clockSyncBlocked && !snap.financialWritesBlocked;
                const levelIncreased = freshProgress && lastKnownLevel !== null && level > lastKnownLevel;
                const homeProgressChanged = freshProgress && !homeMotionNeedsBaseline && !wasPresentationOnly
                    && !document.hidden && currentTab === 'beranda' && !nativeCalendarVisible;
                const lvlEl = document.getElementById('header-level-val');
                const xpEl = document.getElementById('header-xp-val');
                if (lvlEl) lvlEl.textContent = `Lv. ${snap.playerProgress.level}`;
                if (xpEl) xpEl.textContent = `${snap.playerProgress.xpInCurrentLevel} / ${snap.playerProgress.levelSpanXp} XP`;
                const pct = Math.max(0, Math.min(100, 100 * snap.playerProgress.xpInCurrentLevel / (snap.playerProgress.levelSpanXp || 1)));
                const track = document.getElementById('home-xp-track');
                if (track && track.firstElementChild) {
                    const priorPct = Number(track.getAttribute('aria-valuenow'));
                    track.firstElementChild.style.width = `${pct}%`;
                    track.setAttribute('aria-valuenow', pct);
                    if (homeProgressChanged && !flowPanel && !levelIncreased && priorPct >= 0 && pct > priorPct) {
                        playUiMotion(track.firstElementChild, [
                            { transform: `scaleX(${priorPct / pct})` }, { transform: 'scaleX(1)' }
                        ], 230);
                    }
                }
                const achCountEl = document.getElementById('home-achievement-count');
                if (achCountEl) achCountEl.textContent = `${snap.playerProgress.achievementsUnlocked}/${snap.playerProgress.totalAchievements} pencapaian diraih`;

                if (freshProgress) {
                    const newBadge = lastKnownAchievements !== null && snap.playerProgress.achievementsUnlocked > lastKnownAchievements;
                    const badgeMessage = `Badge baru diraih! (${snap.playerProgress.achievementsUnlocked}/${snap.playerProgress.totalAchievements})`;
                    if (levelIncreased) {
                        showGameToast('achievement', 'Level Naik!', `Selamat! Kamu telah mencapai Level ${level}` + (newBadge ? ' · ' + badgeMessage : ''));
                        if (homeProgressChanged) {
                            homeLevelPending = true;
                            showHomeLevelCelebration();
                        }
                    }
                    if (newBadge && !levelIncreased) {
                        showGameToast('achievement', 'Pencapaian Terbuka!', badgeMessage);
                    }
                    lastKnownLevel = Number.isFinite(level) ? level : null;
                    lastKnownAchievements = snap.playerProgress.achievementsUnlocked;
                    homeMotionNeedsBaseline = document.hidden;
                }
            }

            if (snap.career) {
                const cTitleEl = document.getElementById('career-agenda-title');
                if (cTitleEl) cTitleEl.textContent = snap.career.title;
                const cMisEl = document.getElementById('home-mission-progress');
                if (cMisEl) cMisEl.textContent = `${snap.career.missions.filter(m => m.completed).length}/${snap.career.missions.length} misi selesai`;
            }
            const accNameEl = document.getElementById('context-account-name');
            if (accNameEl) {
                accNameEl.textContent = currentAccount ? (currentAccount.type === 'CLIENT' ? 'Klien: ' + currentAccount.name : (currentAccount.name || 'Pribadi')) : 'Pribadi';
            }
            if (presentationOnly) return;

            // Live Sync ke sub-layar yang sedang aktif
            const ticketVisible = orderModal?.classList.contains('active');
            const baseViewVisible = !flowPanel && !ticketVisible && !nativeCalendarVisible;
            const needMarketQuotes = baseViewVisible && (currentTab === 'beranda' || currentTab === 'pasar');
            const focusedQuote = ticketVisible ? selectedInstrument : activeDetailStock;
            const sharedInstruments = (needMarketQuotes || focusedQuote) && bridge.getInstruments
                ? safeJsonParse(bridge.getInstruments(needMarketQuotes ? '' : focusedQuote.ticker,
                    needMarketQuotes ? '' : focusedQuote.exchange, null, true), null)
                : null;

            if (baseViewVisible && (currentTab === 'aset')) syncPortfolioLive();
            if (needMarketQuotes) updateMarketQuotes(sharedInstruments);
            if (baseViewVisible && currentTab === 'firma') syncBusinessLive();
            if (flowPanel?.dataset.companyDetailId) {
                const company = snap.companySummaries?.find(item => item.id === flowPanel.dataset.companyDetailId);
                if (company) updateCompanySummary(flowPanel, company);
            }
            const calendarContent = document.getElementById('keuangan-subtab-content');
            if (currentTab === 'keuangan' && currentKeuanganSubtab === 'kalender' && snap.clock && calendarContent
                    && calendarContent.dataset.calendarDate !== gameDateKey(snap.clock.timestamp)) {
                calendarContent.replaceChildren();
                renderKeuanganKalender(calendarContent);
            }
            if (activeReceiptRequestId) updateReceiptLive(activeReceiptRequestId);
            if (activeDetailStock && !ticketVisible) updateInstrumentDetailLive(activeDetailStock.id, sharedInstruments);
            if (orderModal && orderModal.classList.contains('active') && selectedInstrument && sharedInstruments) {
                const freshStock = sharedInstruments.find(s => s.id === selectedInstrument.id);
                if (freshStock) {
                    selectedInstrument.currentPrice = freshStock.currentPrice;
                    selectedInstrument.currentPriceRaw = freshStock.currentPriceRaw;
                    const priceEl = document.getElementById('modal-stock-price');
                    if (priceEl && priceEl.textContent !== freshStock.currentPrice) priceEl.textContent = freshStock.currentPrice;
                    if (selectedOrderType() === 'MARKET') updateOrderEstimate();
                }
            }

            if (baseViewVisible && currentTab === 'beranda') {
                if (bridge.getInvestorArchetype) {
                    try {
                        const arch = JSON.parse(bridge.getInvestorArchetype());
                        const archEl = document.getElementById('home-archetype-name');
                        if (archEl && arch && arch.label) archEl.textContent = arch.label;
                    } catch(e) {}
                }
                if (bridge.getCollections) {
                    try {
                        const colRes = JSON.parse(bridge.getCollections());
                        const list = Array.isArray(colRes) ? colRes : (colRes.collections || []);
                        const owned = list.filter(c => c.isOwned).length;
                        const colEl = document.getElementById('home-collection-count');
                        if (colEl) colEl.textContent = `${owned}/${list.length} koleksi dimiliki`;
                    } catch(e) {}
                }
                renderHomeNews();
            }
        } catch (e) {
            let status = document.getElementById('snapshot-status');
            if (!status) {
                status = node('section', 'state-panel'); status.id = 'snapshot-status'; status.setAttribute('role', 'alert');
                document.querySelector('main').prepend(status);
            }
            status.replaceChildren(node('h2', '', 'Progres belum dapat diperbarui'), node('p', '', (latestSnapshot ? 'Data terakhir tetap ditampilkan. ' : '') + e.message));
            flowButton(status, 'Coba muat progres kembali', refreshSnapshot);
        }
    }

    let homeNewsFilter = 'all';

    function renderHomeNews() {
        const container = document.getElementById('home-news-list');
        if (!container) return;
        if (!bridge.getResearchFeed) {
            container.innerHTML = '<p style="font-size:0.85rem; color:var(--text-muted); margin:0;">Layanan kabar pasar belum terhubung.</p>';
            return;
        }
        try {
            const feed = JSON.parse(bridge.getResearchFeed());
            if (feed.success === false || !Array.isArray(feed.news)) throw new Error(feed.message || 'Kabar pasar belum dapat dimuat.');
            const allNews = feed.news.filter(news => !news.releaseId);
            rememberNews(allNews);
            const signature = homeNewsFilter + JSON.stringify(allNews.map(n => [n.id, n.isPublished, n.headline, n.content, n.direction, n.estimatedRange]));
            if (signature === homeNewsSignature && container.childElementCount) { updateNewsEffects(); return; }
            homeNewsSignature = signature;
            if (!allNews.length) {
                container.innerHTML = '<p style="font-size:0.85rem; color:var(--text-muted); margin:0;">Belum ada kabar pasar yang terbit saat ini.</p>';
                return;
            }

            let filtered = allNews;
            if (homeNewsFilter === 'good') {
                filtered = allNews.filter(n => Number(n.sentimentImpact) > 0);
            } else if (homeNewsFilter === 'bad') {
                filtered = allNews.filter(n => Number(n.sentimentImpact) < 0);
            }

            if (!filtered.length) {
                const label = homeNewsFilter === 'good' ? 'kabar baik' : 'kabar buruk';
                container.innerHTML = `<p style="font-size:0.85rem; color:var(--text-muted); margin:0;">Belum ada ${label} yang terbit hari ini.</p>`;
                return;
            }

            container.innerHTML = '';
            filtered.forEach(n => {
                const card = document.createElement('article');
                card.className = 'card news-card';
                card.tabIndex = 0; card.setAttribute('role', 'button'); card.setAttribute('aria-label', `Baca ${n.headline}`);

                const isGood = n.direction === 'POSITIF' || Number(n.sentimentImpact) > 0;
                const isBad = n.direction === 'NEGATIF' || Number(n.sentimentImpact) < 0;

                const top = node('div', 'section-heading');
                top.append(node('span', 'eyebrow', `${n.categoryLabel || 'Pasar'}${n.affectedSector ? ' · ' + n.affectedSector : ''}${n.relatedTicker ? ' (' + n.relatedTicker + ')' : ''}`));
                top.append(node('span', `change-pill ${isGood ? 'positive' : isBad ? 'negative' : ''}`, `Perkiraan dampak: ${n.direction || 'belum tersedia'}${n.estimatedRange ? ' (' + n.estimatedRange + ')' : ''}`));
                const timing = node('div', 'flex-row');
                timing.append(newsEffectNode(n), node('span', '', 'Baca rincian'));
                if (n.confidence) timing.append(node('span', '', `Keyakinan: ${n.confidence}`));
                card.append(top, node('h3', '', n.headline), node('p', '', n.content ? n.content.substring(0, 110) + (n.content.length > 110 ? '…' : '') : 'Isi berita belum tersedia.'), timing);
                card.onclick = () => openNewsDetail(n);
                card.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); card.click(); } };
                container.appendChild(card);
            });
        } catch(e) {
            container.replaceChildren(node('p', 'notice', 'Gagal memuat kabar pasar: ' + e.message));
        }
    }

    function formatPositionMoney(value, currency) {
        const amount = Number(value);
        if (!Number.isFinite(amount)) return 'Belum tersedia';
        if (currency === 'USD') return '$' + amount.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2});
        if (currency === 'IDR') return 'Rp ' + amount.toLocaleString('id-ID', {minimumFractionDigits:0, maximumFractionDigits:0});
        return `${currency || ''} ${amount.toLocaleString('id-ID')}`.trim();
    }

    function positionPnlDisplay(pos) {
        const amount = Number(pos.unrealizedPnLRaw || 0);
        const status = amount > 0 ? 'Untung' : amount < 0 ? 'Rugi' : 'Impas';
        const pnlClass = amount > 0 ? 'positive' : amount < 0 ? 'negative' : 'neutral';
        const sign = amount > 0 ? '+' : '';
        return {pnlClass, text:`${status} · ${sign}${pos.unrealizedPnL} (${sign}${pos.unrealizedPnLPercent || '0.00'}%)`};
    }

    function navigateToStockMarketDetail(instrumentId, ticker, exchange) {
        if (!bridge || !bridge.getInstruments) return;
        try {
            const market = instrumentId?.includes(':') ? instrumentId.split(':')[0] : exchange;
            const stocks = JSON.parse(bridge.getInstruments(ticker, market, null, false));
            const found = stocks.find(stock => instrumentId ? stock.id === instrumentId
                : stock.ticker === ticker && (!market || stock.exchange === market));
            if (found) { openInstrumentDetail(found); return; }
            const offerings = bridge.getIpoOfferings ? JSON.parse(bridge.getIpoOfferings()) : [];
            const ipo = offerings.find(item => !item.isListed && item.ticker === ticker
                && (item.currency === 'USD' ? 'US' : 'IDX') === market);
            if (ipo) { openIpoOfferingDetail(ipo); return; }
            showGameToast('info', 'Emiten', 'Data emiten belum tersedia.');
        } catch (error) {
            showGameToast('warning', 'Emiten', error.message || 'Data emiten gagal dimuat.');
        }
    }

    function renderPositionCard(pos) {
        const card = node('article', 'position-card position-row compact-stockbit-row');
        card.dataset.instrumentId = pos.instrumentId;
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        const lotInfo = pos.lotSize > 0 ? ` (${pos.lots} lot)` : '';
        const sharesText = `${Number(pos.quantity).toLocaleString('id-ID')} saham${lotInfo}`;
        card.setAttribute('aria-label', `Posisi ${pos.ticker || pos.instrumentId} ${pos.exchange || ''}, ${sharesText}, nilai ${pos.marketValue}, laba rugi ${pos.unrealizedPnL} (${pos.unrealizedPnLPercent || '0.00'}%)`);

        // Ketika diklik, langsung menuju ke pasar emitennya
        const openPosition = () => pos.instrumentId === EARNINGS_ISSUER && bridge.getIssuerEarningsRelease
                && latestSnapshot?.gameMode !== 'HISTORICAL_REPLAY'
            ? openPositionDetailModal(pos.instrumentId)
            : navigateToStockMarketDetail(pos.instrumentId, pos.ticker, pos.exchange);
        card.onclick = openPosition;
        card.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPosition(); } };

        // Kolom 1: Ticker & Total Modal (Invested)
        const col1 = node('div', 'port-col-ticker');
        const identity = node('span', 'pos-issuer');
        identity.append(createIssuerLogo({ ...pos, id: pos.instrumentId }), node('strong', 'pos-ticker', pos.ticker || pos.instrumentId));
        col1.append(identity);
        const investedAmount = Number(pos.averageCost || 0) * Number(pos.quantity || 0);
        col1.append(node('small', 'pos-invested', formatPositionMoney(investedAmount, pos.currency)));

        // Kolom 2: Nominal P&L & Label P&L
        const pnlRaw = Number(pos.unrealizedPnLRaw || 0);
        const pnlClass = pnlRaw > 0 ? 'val-pos' : pnlRaw < 0 ? 'val-neg' : 'val-neutral';
        const sign = pnlRaw > 0 ? '+' : '';
        const col2 = node('div', 'port-col-pnl');
        col2.append(node('strong', `pos-pnl-val ${pnlClass}`, `${sign}${pos.unrealizedPnL}`));
        col2.append(node('small', 'pos-pnl-label', 'P&L'));

        // Kolom 3: Persentase P&L & Status (Gain / Loss / Impas)
        const col3 = node('div', 'port-col-pct');
        const statusLabel = pnlRaw > 0 ? 'Gain' : pnlRaw < 0 ? 'Loss' : 'Impas';
        col3.append(node('strong', `pos-pct-val ${pnlClass}`, `${sign}${pos.unrealizedPnLPercent || '0.00'}%`));
        col3.append(node('small', `pos-status-label ${pnlClass}`, statusLabel));

        // Chevron
        const chevron = node('div', 'port-chevron', '›');

        card.append(col1, col2, col3, chevron);
        return card;
    }

    function updatePositionCard(card, pos) {
        const investedEl = card.querySelector('.pos-invested');
        if (investedEl) {
            const investedAmount = Number(pos.averageCost || 0) * Number(pos.quantity || 0);
            investedEl.textContent = formatPositionMoney(investedAmount, pos.currency);
        }

        const pnlRaw = Number(pos.unrealizedPnLRaw || 0);
        const pnlClass = pnlRaw > 0 ? 'val-pos' : pnlRaw < 0 ? 'val-neg' : 'val-neutral';
        const sign = pnlRaw > 0 ? '+' : '';

        const pnlValEl = card.querySelector('.pos-pnl-val');
        if (pnlValEl) {
            pnlValEl.className = `pos-pnl-val ${pnlClass}`;
            pnlValEl.textContent = `${sign}${pos.unrealizedPnL}`;
        }

        const pctValEl = card.querySelector('.pos-pct-val');
        if (pctValEl) {
            pctValEl.className = `pos-pct-val ${pnlClass}`;
            pctValEl.textContent = `${sign}${pos.unrealizedPnLPercent || '0.00'}%`;
        }

        const statusEl = card.querySelector('.pos-status-label');
        if (statusEl) {
            statusEl.className = `pos-status-label ${pnlClass}`;
            statusEl.textContent = pnlRaw > 0 ? 'Gain' : pnlRaw < 0 ? 'Loss' : 'Impas';
        }

        const lotInfo = pos.lotSize > 0 ? ` (${pos.lots} lot)` : '';
        const sharesText = `${Number(pos.quantity).toLocaleString('id-ID')} saham${lotInfo}`;
        card.setAttribute('aria-label', `Posisi ${pos.ticker || pos.instrumentId} ${pos.exchange || ''}, ${sharesText}, nilai ${pos.marketValue}, laba rugi ${pos.unrealizedPnL} (${pos.unrealizedPnLPercent || '0.00'}%)`);
    }

    function openPositionDetailModal(instrumentId, accountId = currentAccount?.id) {
        if (deferViewRead(openPositionDetailModal, ...arguments)) return;
        if (!currentAccount || !bridge.getPortfolio) return;
        try {
            const portfolio = JSON.parse(bridge.getPortfolio(accountId));
            const position = (portfolio.positions || []).find(p => p.instrumentId === instrumentId);
            if (!position) {
                if (instrumentId === EARNINGS_ISSUER) flowText(showFlow('Detail posisi'), 'Status posisi', 'Posisi BBCA sudah tidak tersedia untuk akun ini.');
                return;
            }
            activeDetailPositionInstrumentId = instrumentId;
            const isClosed = position.quantity === 0;
            const panel = showFlow('Detail posisi');
            panel.setAttribute('data-position-instrument-id', instrumentId);
            panel.closest('.flow-page')?.setAttribute('data-position-instrument-id', instrumentId);
            flowText(panel, 'Akun', portfolio.accountName);
            metricCard(panel, position.instrumentId, isClosed ? `${position.marketValue} (Posisi ditutup)` : position.marketValue, isClosed ? 'Posisi telah ditutup · Nilai pasar nol' : 'Nilai posisi saat snapshot');
            const labels = {
                instrumentId: 'Instrumen',
                quantity: 'Jumlah saham',
                currency: 'Mata uang',
                averageCost: 'Biaya rata-rata / saham',
                currentPrice: 'Harga / saham',
                unrealizedPnL: 'Laba/rugi belum terealisasi',
                realizedPnLGross: 'Hasil terealisasi sebelum biaya'
            };
            Object.entries(labels).forEach(([key, label]) => {
                let val = String(position[key] ?? '-');
                if (key === 'averageCost' || key === 'currentPrice') val = formatPositionMoney(position[key], position.currency);
                if (key === 'quantity') {
                    const lotInfo = position.lotSize > 0 && Number(position.quantity) > 0 ? ` (${position.lots} lot)` : '';
                    val = `${position.quantity} saham${lotInfo}`;
                }
                flowText(panel, label, val);
            });
            if (instrumentId === EARNINGS_ISSUER) earningsEntry(panel, 'position', () => openPositionDetailModal(instrumentId, accountId));
            flowText(panel, 'Catatan', isClosed
                ? 'Posisi telah ditutup sepenuhnya. Nilai laba/rugi terealisasi di atas belum dikurangi biaya transaksi.'
                : 'Nilai laba/rugi terealisasi di atas belum dikurangi biaya transaksi.');

            if (instrumentId === EARNINGS_ISSUER && panel.querySelector('.earn-entry')) earningsAction(panel, 'Lihat BBCA di Pasar',
                () => navigateToStockMarketDetail(instrumentId, position.ticker, position.exchange));
            // Tombol tindakan ke tiket order / pasar
            flowButton(panel, 'Beli / Jual saham ini', () => {
                const stock = {
                    id: position.instrumentId,
                    ticker: position.ticker || position.instrumentId.split(':')[1] || position.instrumentId,
                    exchange: position.exchange || (position.instrumentId.startsWith('US:') ? 'US' : 'IDX'),
                    lotSize: position.lotSize || 100,
                    currency: position.currency || 'IDR',
                    currentPriceRaw: position.currentPrice,
                    currentPrice: formatMoney(Number(position.currentPrice), position.currency)
                };
                openOrderTicket(stock, null);
            });
            playUiEntrance(panel);
        } catch(e) {
            console.warn('Gagal membuka detail posisi:', e);
        }
    }

    function renderPortfolioEmpty(parent) {
        emptyState(parent, 'Belum ada posisi', 'Pilih saham di Pasar dan tinjau order pertamamu.');
        const search = node('button', 'btn-primary', 'Cari saham');
        search.type = 'button';
        search.addEventListener('click', () => switchTab('pasar'));
        parent.querySelector('.empty-state').append(search);
    }

    function setPortfolioDataStale(stale) {
        const existing = document.getElementById('portfolio-data-status');
        if (!stale) { existing?.remove(); return; }
        if (existing || document.getElementById('asset-summary')?.dataset.portfolioLoaded !== 'true') return;
        const notice = node('section', 'notice');
        notice.id = 'portfolio-data-status';
        notice.setAttribute('role', 'status');
        notice.append(node('p', '', 'Portofolio belum dapat diperbarui. Angka yang tampil adalah snapshot terakhir yang berhasil dimuat.'));
        const retry = node('button', 'btn-primary', 'Coba perbarui portofolio');
        retry.type = 'button';
        retry.addEventListener('click', () => syncPortfolioLive());
        notice.append(retry);
        document.querySelector('#view-aset .page-heading')?.after(notice);
    }

    function syncPortfolioLive() {
        if (!(currentTab === 'aset')) return;
        const posContainer = document.getElementById('portfolio-positions-list');
        const summary = document.getElementById('asset-summary');
        if (!posContainer || !summary || !currentAccount || !bridge.getPortfolio) return;
        try {
            const portfolio = JSON.parse(bridge.getPortfolio(currentAccount.id));
            if (!portfolio || !portfolio.success) { setPortfolioDataStale(true); return; }
            setPortfolioDataStale(false);
            if (summary.dataset.portfolioLoaded !== 'true') { loadAsetView(); return; }

            // Update Net Worth di summary
            const nwEl = summary.querySelector('.metric-hero');
            if (nwEl && portfolio.netWorth) {
                nwEl.textContent = portfolio.netWorth;
            }

            const assetDate = summary.querySelector('.portfolio-asset-date');
            if (assetDate) assetDate.textContent = portfolioAssetDate();

            // Update Allocation Bar
            const barFill = summary.querySelector('.allocation-bar span');
            if (barFill && portfolio.positionsSharePercent != null) {
                barFill.style.width = `${Math.max(0, Math.min(100, Number(portfolio.positionsSharePercent)))}%`;
            }

            // Update Cash Values di Dompet (IDR dan USD)
            if (portfolio.cash) {
                const rows = summary.querySelectorAll('.data-row');
                rows.forEach(r => {
                    const span = r.querySelector('span');
                    const strong = r.querySelector('strong');
                    if (!span || !strong) return;
                    const label = span.textContent.trim().toLowerCase();
                    if (portfolio.cash.IDR) {
                        if (label === 'kas (valuasi idr)') strong.textContent = portfolio.cashValueIdr;
                        if (label === 'idr total') strong.textContent = portfolio.cash.IDR.total;
                        if (label === 'idr tersedia') strong.textContent = portfolio.cash.IDR.available;
                        if (label === 'idr tertahan') strong.textContent = portfolio.cash.IDR.reserved;
                    }
                    if (portfolio.cash.USD) {
                        if (label === 'usd total') strong.textContent = portfolio.cash.USD.total;
                        if (label === 'usd tersedia') strong.textContent = portfolio.cash.USD.available;
                        if (label === 'usd tertahan') strong.textContent = portfolio.cash.USD.reserved;
                    }
                    if (label.includes('laba/rugi mengambang')) strong.textContent = portfolio.totalUnrealizedPnL;
                    if (label.includes('hasil terealisasi')) strong.textContent = portfolio.totalRealizedPnL;
                    if (label.includes('posisi saham')) strong.textContent = portfolio.positionsValueIdr;
                    if (label === 'kewajiban') strong.textContent = portfolio.liabilities;
                    if (label.includes('kurs valuasi') && portfolio.valuationRateUsdIdr) strong.textContent = portfolio.valuationRateUsdIdr;
                });
            }

            // Reconcile Positions List in place
            if (portfolio.positions) {
                const activePositions = portfolio.positions.filter(p => Number(p.quantity) > 0);
                const currentCards = posContainer.querySelectorAll('.position-card, .position-row');
                if (activePositions.length === 0) {
                    if (currentCards.length > 0 || !posContainer.querySelector('.empty-state')) {
                        posContainer.replaceChildren();
                        renderPortfolioEmpty(posContainer);
                    }
                } else {
                    const empty = posContainer.querySelector('.empty-state');
                    if (empty) empty.remove();
                    const existingCards = Array.from(currentCards);
                    const currentIds = existingCards.map(c => c.dataset.instrumentId);
                    const activeIds = activePositions.map(p => p.instrumentId);
                    const cardsById = new Map(existingCards.map(card => [card.dataset.instrumentId, card]));
                    const isSameList = currentIds.length === activeIds.length && currentIds.every((id, idx) => id === activeIds[idx]);
                    if (isSameList) {
                        activePositions.forEach(pos => {
                            const card = cardsById.get(pos.instrumentId);
                            if (card) updatePositionCard(card, pos);
                        });
                    } else {
                        const focusedInstrumentId = document.activeElement?.closest('.position-card')?.dataset.instrumentId;
                        const nextCards = activePositions.map(pos => {
                            const card = cardsById.get(pos.instrumentId) || renderPositionCard(pos);
                            if (cardsById.has(pos.instrumentId)) updatePositionCard(card, pos);
                            return card;
                        });
                        posContainer.replaceChildren(...nextCards);
                        const focusedCard = nextCards.find(card => card.dataset.instrumentId === focusedInstrumentId);
                        if (focusedCard) focusedCard.focus({preventScroll:true});
                    }
                }
            }

            // Update open Position Detail modal if currently visible
            if (activeDetailPositionInstrumentId && flowPanel && (flowPanel.getAttribute('data-position-instrument-id') === activeDetailPositionInstrumentId || flowPanel.closest('.flow-page')?.getAttribute('data-position-instrument-id') === activeDetailPositionInstrumentId)) {
                const curPos = (portfolio.positions || []).find(p => p.instrumentId === activeDetailPositionInstrumentId);
                const metricHero = flowPanel.querySelector('.metric-hero');
                const heroCaption = flowPanel.querySelector('.hero-caption');
                const rows = flowPanel.querySelectorAll('.data-row');
                const isUsd = activeDetailPositionInstrumentId.startsWith('US:');
                const zeroVal = formatPositionMoney(0, isUsd ? 'USD' : 'IDR');

                if (curPos) {
                    const isClosed = curPos.quantity === 0;
                    if (metricHero) {
                        metricHero.textContent = isClosed ? `${curPos.marketValue || zeroVal} (Posisi ditutup)` : curPos.marketValue;
                    }
                    if (heroCaption) {
                        heroCaption.textContent = isClosed ? 'Posisi telah ditutup · Nilai pasar nol' : 'Nilai posisi saat snapshot';
                    }
                    rows.forEach(r => {
                        const lbl = r.querySelector('span')?.textContent;
                        const str = r.querySelector('strong');
                        if (!lbl || !str) return;
                        if (lbl === 'Jumlah saham') str.textContent = `${Number(curPos.quantity).toLocaleString('id-ID')} saham${curPos.lotSize > 0 && Number(curPos.quantity) > 0 ? ` (${curPos.lots} lot)` : ''}`;
                        if (lbl === 'Mata uang') str.textContent = String(curPos.currency);
                        if (lbl === 'Harga / saham') str.textContent = formatPositionMoney(curPos.currentPrice, curPos.currency);
                        if (lbl === 'Biaya rata-rata / saham') str.textContent = formatPositionMoney(curPos.averageCost, curPos.currency);
                        if (lbl === 'Laba/rugi belum terealisasi') str.textContent = String(curPos.unrealizedPnL);
                        if (lbl === 'Hasil terealisasi sebelum biaya') str.textContent = String(curPos.realizedPnLGross ?? '-');
                        if (lbl === 'Catatan') {
                            str.textContent = isClosed 
                                ? 'Posisi telah ditutup sepenuhnya. Nilai laba/rugi terealisasi di atas belum dikurangi biaya transaksi.'
                                : 'Nilai laba/rugi terealisasi di atas belum dikurangi biaya transaksi.';
                        }
                    });
                } else {
                    if (metricHero) metricHero.textContent = `${zeroVal} (Posisi ditutup)`;
                    if (heroCaption) heroCaption.textContent = 'Posisi telah ditutup · Nilai pasar nol';
                    rows.forEach(r => {
                        const lbl = r.querySelector('span')?.textContent;
                        const str = r.querySelector('strong');
                        if (!lbl || !str) return;
                        if (lbl === 'Jumlah saham') str.textContent = '0 saham';
                        if (lbl === 'Laba/rugi belum terealisasi') str.textContent = zeroVal;
                        if (lbl === 'Catatan') str.textContent = 'Posisi telah ditutup sepenuhnya. Nilai laba/rugi terealisasi di atas belum dikurangi biaya transaksi.';
                    });
                }
            }
        } catch(e) {
            setPortfolioDataStale(true);
            console.warn('Portfolio sync error:', e);
        }
    }

    function syncBusinessLive() {
        if (currentTab !== 'firma') return;
        try {
            const comps = latestSnapshot?.companySummaries || [];
            comps.forEach(c => {
                const cCard = document.querySelector(`[data-company-id="${c.id}"]`);
                if (!cCard) return;
                const rows = cCard.querySelectorAll('.data-row');
                rows.forEach(r => {
                    const label = r.querySelector('span')?.textContent;
                    const strong = r.querySelector('strong');
                    if (!label || !strong) return;
                    if (label === 'Saldo kas perusahaan' || label === 'Kas operasional') strong.textContent = formatMoney(c.cash);
                    if (label === 'Arus kas bersih · hari terakhir') strong.textContent = companyCashflowLabel(c.latestOperations) || 'Belum ada laporan';
                    if (label === 'Data usaha') strong.textContent = companyDataDate() || '––';
                    if (label === 'Perkiraan laba bersih') {
                        strong.textContent = c.dailyNetProfit == null ? 'Belum tersedia' : `${Number(c.dailyNetProfit) >= 0 ? '+' : ''}${formatMoney(c.dailyNetProfit)} / hari`;
                        strong.className = c.dailyNetProfit == null ? '' : Number(c.dailyNetProfit) >= 0 ? 'positive' : 'negative';
                    }
                    if (label === 'Staf & eksekutif') strong.textContent = `${c.employeeCount == null ? 'Jumlah pegawai belum tersedia' : c.employeeCount + ' pegawai'} · CEO: ${c.ceoName || 'Belum tersedia'}`;
                    if (label === 'Tingkat / level') strong.textContent = `Level ${c.level} · ${c.sectorModel}`;
                    if (label === 'Karyawan & CEO') strong.textContent = `${c.employeeCount == null ? 'Jumlah staf belum tersedia' : c.employeeCount + ' staf operasional'} · CEO: ${c.ceoName || 'Belum tersedia'}`;
                    if (label === 'Pendapatan / payroll harian') strong.textContent = `+Rp ${Number(c.dailyRevenue || 0).toLocaleString('id-ID')} / -Rp ${Number(c.dailyPayroll || 0).toLocaleString('id-ID')}`;
                    if (label === 'Kebijakan kerja & benefit') strong.textContent = `${c.workHours == null ? 'Jam kerja belum tersedia' : c.workHours + ' jam kerja'} · Fasilitas: ${c.benefitTier || 'Belum tersedia'}`;
                });
            });

            if (bridge.getCollections) {
                const colRes = JSON.parse(bridge.getCollections());
                const items = colRes.collections || colRes.items || [];
                items.forEach(item => {
                    const iCard = document.querySelector(`[data-collection-id="${item.id}"]`);
                    if (!iCard) return;
                    const rows = iCard.querySelectorAll('.data-row');
                    rows.forEach(r => {
                        const label = r.querySelector('span')?.textContent;
                        const strong = r.querySelector('strong');
                        if (!label || !strong) return;
                        if (label === 'Status kepemilikan') strong.textContent = item.isOwned ? 'Dimiliki pemain' : 'Tersedia di galeri';
                        if (label === 'Valuasi terkini') strong.textContent = formatMoney(item.currentValuation);
                        if (label === 'Biaya pemeliharaan') strong.textContent = item.dailyMaintenanceCost == null ? 'Belum tersedia' : `${formatMoney(item.dailyMaintenanceCost)} / hari`;
                    });
                });
            }
        } catch(e) {
            console.warn('Business sync error:', e);
        }
    }

    function formatOrderStatus(status) {
        const map = {
            'FILLED': 'Terisi penuh',
            'PARTIALLY_FILLED': 'Terisi sebagian',
            'OPEN': 'Mengantre',
            'CANCELLED': 'Dibatalkan',
            'REJECTED': 'Ditolak',
            'EXPIRED': 'Kedaluwarsa',
            'PENDING_TRIGGER': 'Menunggu pemicu',
            'UNKNOWN': 'Status belum pasti'
        };
        return map[status] || status;
    }

    function decorateOrderStatus(row, status) {
        row.dataset.orderState = status;
        const icon = ({OPEN:'open', CANCELLED:'cancelled', FILLED:'filled', PENDING_TRIGGER:'pending_trigger',
            REJECTED:'rejected', EXPIRED:'expired', PARTIALLY_FILLED:'partially_filled'})[status] || 'unknown';
        const label = row.firstElementChild;
        label.querySelector('img')?.remove();
        label.prepend(portraitImage(`status_${icon}.svg`));
    }

    function receiptOrderQuantity(shares, lotSize) {
        if (shares == null) return 'Belum tersedia';
        return lotSize > 1 ? `${Number(shares) / lotSize} lot` : `${shares} saham`;
    }

    function receiptRow(panel, label, value) {
        let row = Array.from(panel.querySelectorAll('.data-row')).find(item => item.querySelector('span')?.textContent === label);
        if (!row) row = flowText(panel, label, value);
        else {
            const strong = row.querySelector('strong');
            if (strong && strong.textContent !== value) strong.textContent = value;
        }
    }

    function renderReceiptAmounts(panel, receipt) {
        const currency = receipt.currency === 'USD' ? 'USD' : 'IDR';
        const amount = raw => formatMoney(Number(raw), currency);
        const totals = panel.querySelector('.order-receipt-totals');
        if (totals) {
            const cancelled = receipt.status === 'CANCELLED';
            const activeLabel = cancelled ? 'Dibatalkan' : 'Sisa aktif';
            totals.querySelector(`[data-quantity-label]:not([data-quantity-label="${activeLabel}"])`)?.remove();
            receiptRow(totals, 'Terisi aktual', receiptOrderQuantity(receipt.filledQuantity, receipt.lotSize));
            receiptRow(totals, activeLabel,
                receiptOrderQuantity(cancelled ? receipt.cancelledQuantity ?? receipt.remainingQuantity : receipt.remainingQuantity, receipt.lotSize));
            totals.lastElementChild.dataset.quantityLabel = activeLabel;
        }
        const cash = panel.querySelector('.order-receipt-cash');
        if (cash && receipt.orderCashHeldRaw != null) {
            receiptRow(cash, 'Kas masih tertahan', amount(receipt.orderCashHeldRaw));
            receiptRow(cash, 'Kas tersedia sekarang', amount(receipt.accountCashAvailableRaw));
            if (receipt.status === 'CANCELLED' && Number(receipt.orderCashHeldRaw) === 0)
                receiptRow(cash, 'Pelepasan dana', 'Kas tertahan sudah dilepas.');
        }
        const details = panel.querySelector('.order-receipt-details') || panel;
        if (receipt.type === 'LIMIT') receiptRow(details,'Harga limit',formatOrderLimitPrice(receipt) || 'Data tidak tersedia');
        if (Number(receipt.filledQuantity) > 0 && receipt.executionDataComplete === false) {
            receiptRow(details,'Harga rata-rata terisi','Data tidak lengkap');
            receiptRow(details,receipt.side === 'SELL' ? 'Nilai jual' : 'Nilai transaksi terisi','Data tidak lengkap');
        }
        if (receipt.side === 'SELL' && Number(receipt.filledQuantity) > 0)
            receiptRow(details,'Laba/rugi terealisasi bersih',receipt.realizedNetPnlRaw == null ? 'Data tidak lengkap' : amount(receipt.realizedNetPnlRaw));
        if (receipt.averageFillPriceRaw != null && Number(receipt.filledQuantity) > 0)
            receiptRow(details, 'Harga rata-rata terisi', amount(receipt.averageFillPriceRaw));
        if (receipt.filledValueRaw != null && Number(receipt.filledQuantity) > 0)
            receiptRow(details, receipt.side === 'SELL' ? 'Nilai jual' : 'Nilai transaksi terisi', amount(receipt.filledValueRaw));
        if (receipt.leverageMultiplier) {
            receiptRow(details, 'Leverage', `${receipt.leverageMultiplier}x`);
            if (receipt.ownCashRaw != null) receiptRow(details, 'Modal sendiri', amount(receipt.ownCashRaw));
            receiptRow(details, 'Pokok pinjaman', amount(receipt.marginPrincipalRaw));
        }
        if (receipt.feeDataAvailable) {
            receiptRow(details, 'Biaya transaksi aktual', amount(receipt.actualFeeRaw));
            receiptRow(details, receipt.leverageMultiplier ? 'Total pembelian & fee'
                : receipt.cashImpactDirection === 'INFLOW' ? 'Kas bersih diterima' : 'Kas bersih dibayarkan', amount(receipt.cashImpactRaw));
        } else if (Number(receipt.filledQuantity) > 0) {
            receiptRow(details, 'Biaya transaksi aktual', 'Data tidak lengkap');
        } else if (receipt.orderId && receipt.filledQuantity === 0) {
            receiptRow(details, 'Biaya transaksi aktual', amount(0));
        }
    }

    const lastRecordedReceiptFilled = new Map();
    function updateReceiptLive(reqId) {
        if (!flowPanel || !reqId) return;
        const receiptAttr = flowPanel.getAttribute('data-receipt-request-id');
        if (receiptAttr !== reqId) return;
        if (!bridge.getOrderStatus) return;
        try {
            const raw = bridge.getOrderStatus(reqId);
            const statusObj = JSON.parse(raw);
            if (!statusObj || !statusObj.success) return;
            const row = flowPanel.querySelector('.order-receipt-status');
            if (!row) return;
            if (!flowPanel.querySelector('.order-receipt-totals')) {
                showOrderReceipt(statusObj, true);
                return;
            }
            renderReceiptAmounts(flowPanel, statusObj);
            if (statusObj.message) {
                const message = flowPanel.querySelector('.order-receipt-message');
                message.textContent = statusObj.message;
                message.hidden = false;
            }
            const status = statusObj.status;
            if (row.dataset.orderState !== status) {
                const strong = row.querySelector('strong');
                strong.textContent = formatOrderStatus(status);
                strong.dataset.status = status;
                decorateOrderStatus(row, status);
                highlightOrderStatus(row, status);
                const announcements = {
                    FILLED: ['success', 'Order Terisi Penuh!', `${statusObj.filledQuantity} saham telah terisi`],
                    PENDING_TRIGGER: ['info', 'Order Pemicu Aktif', 'Menunggu kondisi harga pemicu terpenuhi'],
                    CANCELLED: ['info', 'Order Dibatalkan', 'Sisa order dibatalkan'],
                    EXPIRED: ['info', 'Order Kedaluwarsa', 'Masa berlaku order telah berakhir'],
                    REJECTED: ['info', 'Order Ditolak', 'Order ditolak bursa']
                };
                const announcement = announcements[status];
                if (announcement) {
                    const [kind, title, description] = announcement;
                    showGameToast(kind, title, `${statusObj.instrumentId}: ${description}`, 'RECEIPT:' + status + ':' + reqId);
                }
                if (!statusObj.canCancel) flowPanel.querySelector('[data-receipt-cancel]')?.remove();
            }
            if (status === 'PARTIALLY_FILLED' && statusObj.filledQuantity > (lastRecordedReceiptFilled.get(reqId) || 0)) {
                showGameToast('info', 'Order Terisi Sebagian', `${statusObj.instrumentId}: ${statusObj.filledQuantity} saham terisi`,
                    'RECEIPT_PARTIAL:' + reqId + ':' + statusObj.filledQuantity);
            }
            lastRecordedReceiptFilled.set(reqId, statusObj.filledQuantity || 0);
        } catch(e) {
            console.warn('Receipt sync error:', e);
        }
    }

    function renderTape(container, trades) {
        if (container) container.innerHTML = '';
    }

    function updateIssuerOwnership(panel, stockId) {
        if (!panel?.isConnected || panel.dataset.instrumentId !== stockId) return;
        const status = panel.querySelector('.ownership-status');
        const meta = panel.querySelector('.ownership-meta');
        const list = panel.querySelector('.ownership-list');
        const wasLoaded = panel.dataset.status === 'success';
        panel.dataset.status = 'loading';
        panel.setAttribute('aria-busy', 'true');
        try {
            const snapshot = bridgeResult('getIssuerOwnership', stockId);
            if (snapshot.instrumentId !== stockId) throw new Error('Identitas emiten tidak cocok');
            panel.dataset.coverage = snapshot.coverage;
            panel.dataset.refreshCount = String(Number(panel.dataset.refreshCount || 0) + 1);

            const totalShares = Number(snapshot.sharesOutstanding || snapshot.issuedShares || 0);
            const rawHolders = snapshot.holders || [];
            if (status) {
                const coverageNote = snapshot.coverageNote || '';
                if (status.textContent !== coverageNote) status.textContent = coverageNote;
                status.style.display = coverageNote ? 'block' : 'none';
                status.setAttribute('role', 'status');
            }

            const ownSig = JSON.stringify([totalShares, rawHolders, snapshot.coverage, snapshot.coverageNote]);
            if (panel._lastOwnershipSig === ownSig && wasLoaded && list.childElementCount > 0) {
                panel.dataset.status = 'success';
                panel.removeAttribute('aria-busy');
                return;
            }
            panel._lastOwnershipSig = ownSig;

            const mappedShares = Number(snapshot.mappedShares || 0);
            const unmappedShares = Number(snapshot.unknownLegacyShares || 0);
            const unmappedPct = totalShares > 0 ? (unmappedShares / totalShares) * 100 : 0;
            const mappedPct = totalShares > 0 ? (mappedShares / totalShares) * 100 : 0;

            meta.replaceChildren();
            const summaryBox = document.createElement('div');
            summaryBox.style.cssText = 'background:var(--surface); border:1px solid rgba(227, 189, 127, 0.2); border-radius:12px; padding:10px 12px; margin-bottom:12px; box-sizing:border-box; width:100%; min-width:0;';
            const totalSharesDisplay = totalShares >= 1000000000
                ? (totalShares / 1000000000).toFixed(2) + ' Miliar Lbr'
                : (totalShares > 0 ? totalShares.toLocaleString('id-ID') + ' Lbr' : 'Belum tersedia');

            summaryBox.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; min-width:0;">
                    <span style="font-size:0.75rem; color:var(--text-secondary); text-transform:uppercase; font-weight:700;">Total Saham Beredar</span>
                    <strong style="color:var(--text); font-size:0.88rem; white-space:nowrap;">${totalSharesDisplay}</strong>
                </div>
                <div style="height:10px; border-radius:5px; overflow:hidden; display:flex; margin:8px 0 6px; background:rgba(255,255,255,0.08); width:100%; box-sizing:border-box;">
                    <div style="width:${mappedPct}%; background:#F59E0B;" title="Tercatat ${mappedPct.toFixed(1)}%"></div>
                    <div style="width:${unmappedPct}%; background:#10B981;" title="Belum terpetakan ${unmappedPct.toFixed(1)}%"></div>
                </div>
                <div style="display:flex; flex-wrap:wrap; gap:10px; font-size:0.72rem; color:var(--text-secondary);">
                    <span><strong style="color:#F59E0B;">■</strong> Tercatat (${mappedPct.toFixed(1)}%)</span>
                    <span><strong style="color:#10B981;">■</strong> Belum terpetakan (${unmappedPct.toFixed(1)}%)</span>
                </div>
            `;
            meta.appendChild(summaryBox);

            list.replaceChildren();
            const displayCards = [];

            let otherSmallHoldersShares = 0;
            rawHolders.filter(holder => !holder.isTreasury).forEach(holder => {
                const qty = Number(holder.quantity || 0);
                if (qty > 0) {
                    const pct = (qty / totalShares) * 100;
                    // Aturan Bursa & Pemilik: Pemegang saham di bawah 1% tidak ditampilkan namanya (kecuali pemain sendiri)
                    if (pct >= 1.0 || holder.isPersonalPlayer) {
                        displayCards.push({
                            name: holder.name + (holder.isPersonalPlayer ? ' (Saya)' : ''),
                            quantity: qty,
                            percent: pct,
                            tag: holder.isPersonalPlayer ? 'Portofolio Saya' : 'Pemegang Saham >1%',
                            tagBg: holder.isPersonalPlayer ? 'rgba(20,241,149,0.2)' : 'rgba(255,255,255,0.08)',
                            tagColor: holder.isPersonalPlayer ? 'var(--teal)' : 'var(--text-muted)'
                        });
                    } else {
                        otherSmallHoldersShares += qty;
                    }
                }
            });

            if (otherSmallHoldersShares > 0) {
                const otherPct = (otherSmallHoldersShares / totalShares) * 100;
                displayCards.push({
                    name: 'Akun tercatat di bawah 1%',
                    quantity: otherSmallHoldersShares,
                    percent: otherPct,
                    tag: 'Gabungan akun',
                    tagBg: 'rgba(255,255,255,0.06)',
                    tagColor: 'var(--text-muted)'
                });
            }

            if (unmappedShares > 0) {
                displayCards.push({
                    name: 'Saham belum terpetakan',
                    quantity: unmappedShares,
                    percent: unmappedPct,
                    tag: 'Atribusi belum tersedia',
                    tagBg: 'rgba(16,185,129,0.2)',
                    tagColor: '#10B981'
                });
            }

            displayCards.forEach(item => {
                const card = document.createElement('div');
                card.className = 'shareholder-card';
                card.style.cssText = 'background:var(--surface); border:1px solid rgba(227, 189, 127, 0.15); border-radius:10px; padding:10px 12px; margin-bottom:8px; box-sizing:border-box; width:100%; min-width:0;';
                
                const sharesFormatted = item.quantity >= 1000000000
                    ? (item.quantity / 1000000000).toFixed(2) + ' Miliar Lbr'
                    : (item.quantity >= 1000000
                        ? (item.quantity / 1000000).toFixed(2) + ' Juta Lbr'
                        : Number(item.quantity).toLocaleString('id-ID') + ' Lbr');

                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px; min-width:0;">
                        <strong style="color:#FFF; font-size:0.86rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; flex:1;"></strong>
                        <span class="badge" style="background:${item.tagBg}; color:${item.tagColor}; font-weight:700; font-size:0.68rem; flex-shrink:0; white-space:nowrap;">${item.tag}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center; font-variant-numeric:tabular-nums; min-width:0;">
                        <span style="color:var(--text-secondary); font-size:0.78rem;">${sharesFormatted}</span>
                        <strong style="color:var(--text); font-size:0.95rem; font-weight:700; flex-shrink:0;">${item.percent < 0.01 ? '<0.01%' : item.percent.toFixed(2) + '%'}</strong>
                    </div>
                `;
                card.querySelector('strong').textContent = item.name;
                list.appendChild(card);
            });
            panel.dataset.status = 'success';
        } catch (error) {
            panel.dataset.status = 'error';
            panel._lastOwnershipSig = null;
            if (status) {
                status.style.display = 'block';
                status.setAttribute('role', 'alert');
                status.replaceChildren();
                status.append(node('span', '', 'Pemegang saham gagal dimuat: ' + error.message + ' '));
                const retryBtn = node('button', 'btn-secondary', 'Coba Lagi');
                retryBtn.type = 'button';
                retryBtn.style.cssText = 'padding:2px 8px; font-size:0.75rem; min-height:30px; margin-left:6px; cursor:pointer;';
                retryBtn.onclick = (e) => {
                    e.stopPropagation();
                    updateIssuerOwnership(panel, stockId);
                };
                status.append(retryBtn);
            }
        }
        panel.removeAttribute('aria-busy');
    }

    function mountIssuerOwnership(parent, stockId) {
        const panel = node('section', 'issuer-ownership');
        panel.id = 'issuer-ownership-panel';
        panel.dataset.instrumentId = stockId;
        panel.dataset.status = 'unloaded';
        panel.setAttribute('aria-label', 'Struktur Pemegang Saham');
        panel.setAttribute('aria-busy', 'true');
        const status = node('p', 'notice ownership-status', 'Memuat pemegang saham…');
        status.setAttribute('role', 'status');
        panel.append(status, node('div', 'ownership-meta'), node('div', 'ownership-list'));
        parent.append(panel);
        requestAnimationFrame(() => requestAnimationFrame(() => updateIssuerOwnership(panel, stockId)));
    }

    function marketStatsValues(stock) {
        const value = field => stock[field] != null && Number.isFinite(Number(stock[field])) ? Number(stock[field]) : null;
        const result = {};
        for (const field of ['openPriceRaw', 'previousCloseRaw', 'highPriceRaw', 'lowPriceRaw', 'dailyCeilingRaw', 'dailyFloorRaw', 'avgPriceRaw']) {
            const amount = value(field);
            result[field] = amount == null ? '-' : amount.toLocaleString('id-ID', {maximumFractionDigits: 4});
        }
        const lots = value('volumeLots'), turnover = value('dayValueRaw');
        result.volumeLots = lots == null ? '-' : lots >= 1000000 ? (lots / 1000000).toFixed(2) + 'M'
            : lots >= 1000 ? (lots / 1000).toFixed(2) + 'K' : lots.toLocaleString('id-ID', {maximumFractionDigits: 4});
        result.dayValueRaw = turnover == null ? '-' : turnover >= 1000000000000 ? (turnover / 1000000000000).toFixed(2) + ' T'
            : turnover >= 1000000000 ? (turnover / 1000000000).toFixed(2) + ' B'
            : turnover >= 1000000 ? (turnover / 1000000).toFixed(2) + ' M' : formatMoney(turnover, stock.currency);
        return result;
    }

    function updateInstrumentTradeAccess(btnBuy, btnSell, stock, isHalted) {
        const locked = Boolean(stock.isSectorLocked);
        for (const button of [btnBuy, btnSell]) if (button) button.disabled = !stock.isActiveTrading || isHalted || locked;
        if (btnBuy) {
            btnBuy.textContent = locked ? `Terkunci (Lv.${stock.requiredLevel || 4})` : 'BELI';
            btnBuy.title = locked ? `Terbuka pada Level ${stock.requiredLevel || 4}` : '';
        }
        if (btnSell) btnSell.title = locked ? `Terbuka pada Level ${stock.requiredLevel || 4}` : '';
    }

    function updateInstrumentDetailLive(stockId, providedStocks) {
        if (!flowPanel || !stockId) return;
        const detailAttr = flowPanel.getAttribute('data-stock-id') || flowPanel.closest('.flow-page')?.getAttribute('data-stock-id');
        if (detailAttr !== stockId) return;
        const ownershipPanel = flowPanel.querySelector('#issuer-ownership-panel');
        if (ownershipPanel && ownershipPanel.dataset.instrumentId === stockId && !ownershipPanel.hasAttribute('aria-busy')) {
            if (!ownershipPanel.dataset.status || ownershipPanel.dataset.status === 'unloaded') {
                updateIssuerOwnership(ownershipPanel, stockId);
            } else if (ownershipPanel.dataset.status === 'success') {
                updateIssuerOwnership(ownershipPanel, stockId);
            }
        }
        try {
            const stocks = providedStocks || (bridge.getInstruments
                ? JSON.parse(bridge.getInstruments(stockId.slice(stockId.indexOf(':') + 1), stockId.split(':')[0], null, true)) : []);
            const fresh = stocks.find(s => s.id === stockId);
            if (!fresh) return;
            if (activeDetailStock?.id === stockId) Object.assign(activeDetailStock, fresh);

            const metricHero = flowPanel.querySelector('.metric-hero');
            if (metricHero && metricHero.textContent !== fresh.currentPrice) {
                const oldVal = parseCleanPrice(metricHero.textContent);
                const newVal = parseCleanPrice(fresh.currentPriceRaw || fresh.currentPrice);
                metricHero.textContent = fresh.currentPrice;
                if (newVal !== oldVal && !orderModal.classList.contains('active') && !nativeCalendarVisible) {
                    playUiMotion(metricHero, [
                        { color: newVal > oldVal ? 'var(--positive)' : 'var(--negative)' }, { color: 'var(--text)' }
                    ], 280);
                }
            }

            const pill = flowPanel.querySelector('.change-pill');
            if (pill) {
                const isPos = Number(fresh.dailyChangePercent) >= 0;
                pill.className = isPos ? 'change-pill positive' : 'change-pill negative';
                pill.textContent = `${isPos ? '+' : ''}${fresh.dailyChangePercent}% (Hari Ini)`;
            }
            for (const [field, text] of Object.entries(marketStatsValues(fresh))) {
                const value = flowPanel.querySelector(`[data-price-field="${field}"]`);
                if (value && value.textContent !== text) value.textContent = text;
            }

            const book = bridge.getOrderBook ? safeJsonParse(bridge.getOrderBook(stockId), null) : null;
            const isHalted = book && book.haltState && book.haltState !== 'NORMAL';

            // Refresh status pasar text in-place
            const statusStrong = flowPanel.querySelector('#detail-market-status-row strong');
            if (statusStrong && book) {
                statusStrong.textContent = book.haltState || 'NORMAL';
            }

            // Sync suspension notice
            let suspNotice = flowPanel.querySelector('#detail-suspension-notice');
            if (isHalted) {
                if (!suspNotice) {
                    suspNotice = node('p', 'notice', 'Pemberitahuan: Perdagangan instrumen ini sedang di-halt / disuspensi bursa. Order baru tidak dapat diproses.');
                    suspNotice.id = 'detail-suspension-notice';
                    flowPanel.appendChild(suspNotice);
                }
            } else if (suspNotice) {
                suspNotice.remove();
            }

            // Holdings update / clear if 0
            const holdingsCard = document.getElementById('detail-holdings-card');
            if (holdingsCard && currentAccount && bridge.getPortfolio) {
                const port = safeJsonParse(bridge.getPortfolio(currentAccount.id), {});
                const myPos = (port.positions || []).find(p => p.instrumentId === stockId);
                const hSig = myPos ? `${myPos.quantity}:${myPos.marketValue}` : 'none';
                if (holdingsCard._lastSig !== hSig) {
                    holdingsCard._lastSig = hSig;
                    if (myPos && myPos.quantity > 0) {
                        holdingsCard.replaceChildren();
                        flowText(holdingsCard, 'Kepemilikan di portofolio', `${myPos.quantity} saham${fresh.lotSize > 0 ? ' (' + Math.floor(myPos.quantity / fresh.lotSize) + ' lot)' : ''}`);
                        flowText(holdingsCard, 'Nilai posisi', myPos.marketValue);
                    } else {
                        holdingsCard.replaceChildren(node('p', 'notice', 'Belum memiliki posisi pada instrumen ini.'));
                    }
                }
            }

            // Sync dual action button state
            const btnSell = flowPanel.querySelector('.btn-detail-sell');
            const btnBuy = flowPanel.querySelector('.btn-detail-buy');
            updateInstrumentTradeAccess(btnBuy, btnSell, fresh, isHalted);

            // Order Book update
            const depthTable = flowPanel.querySelector('.depth-table');
            if (depthTable && book && book.bids && book.asks) {
                const bookSig = JSON.stringify([book.bids, book.asks]);
                if (depthTable._lastBookSig !== bookSig) {
                    depthTable._lastBookSig = bookSig;
                    const tbody = depthTable.querySelector('tbody');
                    if (tbody) {
                        const rowCount = Math.max(book.bids.length, book.asks.length);
                        tbody.innerHTML = Array.from({ length: rowCount }).map((_, i) => {
                            const b = book.bids[i] || { price: '-', quantity: '-' };
                            const a = book.asks[i] || { price: '-', quantity: '-' };
                            return `<tr>
                                <td class="depth-bid">${b.quantity}</td>
                                <td class="positive clickable-price" data-side="SELL" data-price="${b.price}" style="cursor:pointer;" title="Klik untuk jual">${b.price}</td>
                                <td class="negative clickable-price" data-side="BUY" data-price="${a.price}" style="cursor:pointer;" title="Klik untuk beli">${a.price}</td>
                                <td class="depth-ask">${a.quantity}</td>
                            </tr>`;
                        }).join('');
                    }
                }
            }

            // Tape update
            const tapeSec = flowPanel.querySelector('#detail-tape-section');
            if (tapeSec && book) {
                renderTape(tapeSec, book.recentTrades || []);
            }

            // Canonical bars own OHLC, volume and bucket identity; renderChart skips unchanged data.
            if (typeof flowPanel.refreshChart === 'function') flowPanel.refreshChart();
        } catch(e) {
            console.warn('Detail sync error:', e);
        }
    }

    function showMarketLoadError() {
        setMarketListStatus('');
        const list = document.getElementById('stock-list-container');
        list.replaceChildren();
        document.getElementById('market-highlights').replaceChildren();
        const status = node('section', 'state-panel');
        status.dataset.marketLoadError = 'true';
        status.setAttribute('role', 'alert');
        status.append(node('h2', 'card-title', 'Daftar saham belum dapat dimuat'),
            node('p', '', 'Harga sebelumnya tidak ditampilkan. Coba muat ulang daftar saham.'));
        const retry = node('button', 'btn-secondary', 'Coba lagi');
        retry.type = 'button'; retry.onclick = loadPasarView;
        status.append(retry); list.append(status);
    }

    function loadPasarView() {
        if (deferViewRead(loadPasarView)) return;
        try {
            // Muat Indeks
            const indicesRaw = bridge.getIndices();
            const indices = JSON.parse(indicesRaw);

            // Tambahkan kartu kawasan global jika belum ada di list
            const regionalCards = [
                { id: 'N225', ticker: 'N225', name: 'Nikkei 225', value: 'Kawasan JP', changePercent: 'Data emiten belum disediakan', available: false },
                { id: 'HSI', ticker: 'HSI', name: 'Hang Seng', value: 'Kawasan HK', changePercent: 'Data emiten belum disediakan', available: false },
                { id: 'FTSE', ticker: 'FTSE', name: 'FTSE 100', value: 'Kawasan UK', changePercent: 'Data emiten belum disediakan', available: false },
                { id: 'DAX', ticker: 'DAX', name: 'DAX', value: 'Kawasan DE', changePercent: 'Data emiten belum disediakan', available: false }
            ];

            const allIndices = [...indices];
            regionalCards.forEach(rc => {
                if (!allIndices.some(x => x.ticker === rc.ticker)) allIndices.push(rc);
            });

            const idxContainer = document.getElementById('indices-row');
            idxContainer.innerHTML = '';
            idxContainer.className = 'market-ribbon table-scroll';
            allIndices.forEach(idx => {
                const item = document.createElement('div');
                item.className = 'index-card' + (idx.available === false ? ' unavailable' : '');
                item.dataset.ticker = idx.ticker;
                const captionText = (idx.ticker === 'IHSG') ? 'Bursa Efek Indonesia' : ((idx.ticker === 'LQ45') ? '45 Emiten Terlikuid' : (idx.name || 'Indeks Saham'));
                item.innerHTML = `
                    <div class="index-top">
                        <span>${idx.ticker}</span>
                        <span class="eyebrow">${idx.available === false ? 'Global' : 'Saham'}</span>
                    </div>
                    <strong>${idx.value}</strong>
                    <div class="index-change-val ${idx.available === false ? '' : idx.up ? 'positive' : 'negative'}">
                        ${idx.changePercent || ''}
                    </div>
                    <div class="index-caption">${captionText}</div>
                `;
                item.tabIndex = 0;
                item.setAttribute('role', 'button');
                item.setAttribute('aria-label', `Detail indeks ${idx.ticker}`);
                item.addEventListener('click', () => openIndexDetail(idx));
                item.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openIndexDetail(idx); }
                });
                idxContainer.appendChild(item);
            });

            // Muat Saham
            const sectorSelect = document.getElementById('filter-sector-select');
            const selectedSector = sectorSelect.value;
            const sectors = [...new Set(JSON.parse(bridge.getInstruments('', '', null, true))
                .map(stock => stock.sector).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'id'));
            // ponytail: kategori mengikuti katalog domain, tanpa daftar sektor kedua di UI.
            sectorSelect.replaceChildren(new Option('Semua kategori', ''), ...sectors.map(sector => new Option(sector, sector)));
            sectorSelect.value = sectors.includes(selectedSector) ? selectedSector : '';
            loadStocks();
        } catch (e) {
            console.error('Gagal memuat pasar:', e);
            showMarketLoadError();
        }
    }

    function selectMarketMovers(stocks) {
        const valid = [...new Map(stocks.filter(stock => stock.id && stock.dailyChangePercent !== null
            && stock.dailyChangePercent !== '' && Number.isFinite(Number(stock.dailyChangePercent)))
            .map(stock => [stock.id, stock])).values()];
        const tie = (a, b) => String(a.ticker).localeCompare(String(b.ticker)) || String(a.id).localeCompare(String(b.id));
        return {
            gainers: valid.filter(stock => Number(stock.dailyChangePercent) > 0)
                .sort((a, b) => Number(b.dailyChangePercent) - Number(a.dailyChangePercent) || tie(a, b)).slice(0, 3),
            losers: valid.filter(stock => Number(stock.dailyChangePercent) < 0)
                .sort((a, b) => Number(a.dailyChangePercent) - Number(b.dailyChangePercent) || tie(a, b)).slice(0, 3)
        };
    }

    function marketSearchKey() {
        return JSON.stringify(['search-stock-input', 'filter-exchange-select', 'filter-sector-select', 'filter-list-select']
            .map(id => document.getElementById(id).value));
    }

    function openMarketSearchResult(stock, searchKey) {
        if (searchKey === marketSearchKey()) openInstrumentDetail(stock);
    }

    function renderMarketHighlights(stocks) {
        const highlights = document.getElementById('market-highlights');
        if (!highlights) return;
        const searchKey = marketSearchKey();
        const activeId = highlights.querySelector(':focus')?.dataset.instrumentId;
        const groups = selectMarketMovers(stocks);
        const sig = JSON.stringify([searchKey, groups.gainers.concat(groups.losers).map(s => [s.id, s.currentPrice, s.dailyChangePercent])]);
        if (highlights._lastSig === sig && highlights.childElementCount > 0) return;
        highlights._lastSig = sig;
        highlights.replaceChildren();
        [['gainers', '3 Penguat'], ['losers', '3 Pelemah']].forEach(([key, title]) => {
            const section = node('section', 'highlight-group');
            section.append(node('h3', '', title));
            groups[key].forEach((stock, index) => {
                const button = node('button', 'highlight' + (key === 'losers' ? ' loss' : ''));
                button.type = 'button'; button.dataset.instrumentId = stock.id;
                const percent = Number(stock.dailyChangePercent);
                const priceStr = stock.currentPrice ? ` · ${stock.currentPrice}` : '';
                button.append(node('span', '', `${index + 1}. ${stock.ticker}${priceStr}`), node('strong', '', `${percent > 0 ? '+' : ''}${percent.toLocaleString('id-ID', {maximumFractionDigits: 2})}%`));
                button.setAttribute('aria-label', `Detail ${stock.ticker} ${stock.exchange || ''}, ${percent > 0 ? 'naik' : 'turun'} ${Math.abs(percent)} persen`);
                button.onclick = () => openMarketSearchResult(stock, searchKey); section.append(button);
            });
            if (groups[key].length === 0) {
                section.append(node('p', 'small muted', 'Belum ada fluktuasi signifikan pada sesi ini.'));
            }
            highlights.append(section);
        });
        if (activeId) [...highlights.querySelectorAll('button')].find(button => button.dataset.instrumentId === activeId)?.focus({preventScroll: true});
    }

    let marketStatusTimer;
    function setMarketListStatus(result) {
        const pending = result === null;
        const status = document.getElementById('stock-list-status');
        const wasPending = status.dataset.pending === 'true';
        status.dataset.pending = String(pending);
        document.getElementById('stock-list-updating').hidden = !pending;
        const message = document.getElementById('stock-list-result');
        message.classList.toggle('sr-only', pending);
        if (pending) {
            if (!wasPending) marketStatusTimer = setTimeout(() => { message.textContent = 'Memperbarui hasil…'; }, 400);
        } else {
            clearTimeout(marketStatusTimer);
            if (message.textContent !== result) message.textContent = result;
        }
    }

    function loadStocks() {
        if (deferViewRead(loadStocks)) return;
        const searchKey = marketSearchKey();
        const query = document.getElementById('search-stock-input').value;
        const exchange = document.getElementById('filter-exchange-select').value;
        const sector = document.getElementById('filter-sector-select').value;
        const watchlistOnly = document.getElementById('filter-list-select').value === 'watchlist';
        let stocks;
        try {
            const allStocks = JSON.parse(bridge.getInstruments(query, exchange, sector || null, true));
            if (!Array.isArray(allStocks)) throw new Error('Daftar harga belum tersedia');
            stocks = watchlistOnly ? allStocks.filter(stock => stock.isWatchlist) : allStocks;
        } catch (error) {
            showMarketLoadError(); return;
        }
        const listContainer = document.getElementById('stock-list-container');
        listContainer.innerHTML = '';
        renderMarketHighlights(stocks);
        stocks.forEach(st => listContainer.appendChild(createStockListItem(st, () => openMarketSearchResult(st, searchKey))));
        setMarketListStatus(stocks.length
            ? stocks.length.toLocaleString('id-ID') + ' emiten ditemukan' + (stocks.length === 1 && query.trim() ? ' · ' + stocks[0].ticker : '')
            : watchlistOnly && !query.trim() && !exchange && !sector ? 'Watchlist masih kosong.' : 'Tidak ada emiten untuk pencarian dan filter ini.');
    }


    // Logo v1 keeps its seed, palette and motifs fixed across reloads and listings.
    function issuerLogoSvg(id) {
        const key = String(id || '').normalize('NFKC').trim().toUpperCase();
        let hash = 2166136261;
        for (const char of key) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
        const palettes = [['#124E66','#83E4DA'],['#71451F','#FFE3A3'],['#6C2942','#FFB9C9'],['#294C35','#A9E5A3'],['#423E79','#D3C9FF'],['#754023','#FFD4A7'],['#245575','#A7DFFF'],['#593E5D','#F3C2E2']];
        const [background, foreground] = palettes[hash % palettes.length];
        const marks = [
            '<path d="M15 42 25 17h12l10 25H35l-4-13-4 13z"/><path d="M28 44h6v5h-6z" opacity=".65"/>',
            '<path d="M15 39c-8-11 6-22 14-13 2-15 24-13 23 1 9 5 5 16-4 16H19z" transform="translate(-3 -1)"/><path d="M26 39v-6m7 6V28m7 11v-8" fill="none" stroke="'+background+'" stroke-width="3"/>',
            '<path d="M27 13h9v14h14v9H36v14h-9V36H13v-9h14z"/><path d="m15 18 5 5m23 20 5 5" fill="none" stroke="'+foreground+'" stroke-width="3"/>',
            '<path d="M14 37q8-7 17 0t17 0v7q-8 7-17 0t-17 0zM16 25h30v7H16zM24 14h14v7H24z"/>',
            '<path d="m15 25 16-12 16 12v19H15zm8 4v9h16v-9l-8-6z" fill-rule="evenodd"/><path d="M27 10h8v5h-8zM10 26h7v7h-7zm35 0h7v7h-7z"/>',
            '<path d="M31 12 49 31 31 50 13 31zm0 11-8 8 8 8 8-8z" fill-rule="evenodd"/><path d="m14 13 7 7m21 22 7 7" fill="none" stroke="'+foreground+'" stroke-width="4"/>',
            '<path d="m15 38 9-24h10l-9 24zm13 10 9-24h10l-9 24z"/><path d="M13 43h11v5H13zM38 14h11v5H38z" opacity=".65"/>',
            '<path d="M31 12a19 19 0 1 0 19 19H38a7 7 0 1 1-7-7z"/><path d="M35 12v14h15A19 19 0 0 0 35 12z" opacity=".65"/>',
            '<path d="M18 39c-5-16 4-23 23-26 4 20-3 30-19 30l16-23z"/><path d="m18 46 16-20" fill="none" stroke="'+foreground+'" stroke-width="3"/>',
            '<path d="M13 31 31 13l18 18-18 18z"/><path d="m23 34 8-8 8 8" fill="none" stroke="'+background+'" stroke-width="4"/>',
            '<path d="M14 20h24v8H22v6h25v8H14z"/><path d="m40 14 8 8-8 8z" opacity=".65"/>',
            '<path d="m31 12 6 15 15 4-15 6-6 15-6-15-15-6 15-4z"/><circle cx="31" cy="31" r="5" fill="'+background+'"/>'
        ];
        const themes = { NCLD: 1, SOLR: 11, MEDX: 2, PORT: 3, CHIP: 4, ROBO: 5 };
        const ticker = key.slice(key.indexOf(':') + 1);
        const mark = marks[themes[ticker] ?? (hash >>> 8) % marks.length];
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 62 62" aria-hidden="true"><circle cx="31" cy="31" r="31" fill="${background}"/><g fill="${foreground}">${mark}</g></svg>`;
    }

    function portraitImage(file, className = 'portrait-icon') {
        const image = node('img', className);
        image.alt = '';
        image.decoding = 'async';
        image.loading = 'lazy';
        image.onerror = () => image.remove();
        image.src = 'images/portrait/' + file;
        return image;
    }

    function newsThumbnail(news) {
        const category = {MACRO:'makro', SECTOR:'sektor', COMPANY:'korporasi'}[news.category];
        return portraitImage(`warta-${category || 'makro'}.webp`, 'warta-thumbnail');
    }

    function companyArt(sector, className = 'company-art') {
        const art = {RITEL:'ritel', CONSUMER:'ritel', MANUFAKTUR:'manufaktur', JASA:'jasa', ENERGY:'energi'}[sector];
        return art ? portraitImage(`sektor-${art}.webp`, className) : '';
    }

    function createIssuerLogo(issuer) {
        const id = String(/^(IDX|US):/i.test(issuer.id || '') ? issuer.id
            : `${issuer.currency === 'USD' ? 'US' : 'IDX'}:${issuer.ticker}`).normalize('NFKC').trim().toUpperCase();
        const symbol = node('span', 'stock-symbol');
        symbol.setAttribute('aria-hidden', 'true');
        symbol.innerHTML = issuerLogoSvg(id);
        const referenceLogos = { 'IDX:ADRO': 194, 'IDX:AMRT': 336, 'IDX:ANTM': 477, 'IDX:ARTO': 904, 'IDX:ASII': 1045 };
        if (referenceLogos[id] != null) {
            symbol.classList.add('stock-reference-logo');
            symbol.style.setProperty('--logo-top', String(referenceLogos[id]));
            symbol.replaceChildren();
        }
        const brandLogos = { 'US:ABT': '#008FC7', 'US:AXP': '#2E77BC', 'US:CAT': '#FFCD11', 'US:KO': '#D00013',
            'IDX:BBCA': '#FFFFFF', 'IDX:BMRI': '#FFFFFF', 'IDX:ICBP': '#FFFFFF', 'IDX:GOTO': '#FFFFFF', 'US:AAPL': '#FFFFFF',
            'US:GOOGL': '#FFFFFF', 'US:META': '#FFFFFF', 'US:MSFT': '#FFFFFF', 'US:NFLX': '#FFFFFF',
            'US:NVDA': '#FFFFFF', 'US:TSLA': '#FFFFFF', 'US:AMD': '#FFFFFF',
            'IDX:BBNI': '#FFFFFF', 'IDX:BRIS': '#FFFFFF', 'US:CSCO': '#FFFFFF',
            'US:IBM': '#FFFFFF', 'IDX:INDF': '#FFFFFF', 'US:INTC': '#FFFFFF',
            'IDX:KLBF': '#FFFFFF', 'US:MA': '#FFFFFF', 'US:WMT': '#FFFFFF',
            'US:ABBV': '#FFFFFF', 'US:BAC': '#FFFFFF', 'US:BRK.B': '#FFFFFF',
            'US:BLK': '#FFFFFF', 'US:SCHW': '#FFFFFF', 'US:CVX': '#FFFFFF',
            'US:COST': '#FFFFFF', 'US:LLY': '#FFFFFF', 'US:GE': '#FFFFFF',
            'US:GS': '#FFFFFF',
            'US:HON': '#FFFFFF',
            'US:MS': '#FFFFFF',
            'US:ORCL': '#FFFFFF',
            'US:PEP': '#FFFFFF',
            'US:PG': '#FFFFFF',
            'US:DIS': '#FFFFFF',
            'US:UNH': '#FFFFFF',
            'US:UPS': '#FFFFFF',
            'US:AMZN': '#FFFFFF',
            'US:NKE': '#FFFFFF',
            'US:MCD': '#FFFFFF',
            'US:MRK': '#FFFFFF',
            'IDX:BBTN': '#FFFFFF',
            'IDX:TLKM': '#FFFFFF',
            'US:V': '#FFFFFF',
            'IDX:BBRI': '#FFFFFF',
            'IDX:EXCL': '#FFFFFF',
            'IDX:JPFA': '#FFFFFF',
            'US:HD': '#FFFFFF',
            'IDX:UNVR': '#FFFFFF',
            'IDX:PGAS': '#FFFFFF',
            'IDX:BBHI': '#FFFFFF',
            'US:WFC': '#FFFFFF',
            'US:NEE': '#FFFFFF',
            'US:XOM': '#FFFFFF',
            'US:PFE': '#FFFFFF' };
        if (brandLogos[id]) {
            const image = node('img');
            image.alt = ''; image.hidden = true;
            image.onload = () => { symbol.querySelector('svg')?.remove(); image.hidden = false; symbol.classList.add('stock-brand-logo'); };
            image.onerror = () => image.remove();
            symbol.style.setProperty('--logo-background', brandLogos[id]);
            symbol.style.setProperty('--logo-filter', id === 'US:CAT' || brandLogos[id] === '#FFFFFF' ? 'none' : 'brightness(0) invert(1)');
            image.src = 'images/stock-logos/' + id.replace(':', '-') + '.svg';
            symbol.append(image);
        } else {
            const sector = {
                'Bahan Baku':'bahan-baku', Energi:'energi', Industri:'industri',
                'Infrastruktur & Telekomunikasi':'infrastruktur', Kesehatan:'kesehatan', Keuangan:'keuangan',
                'Komunikasi & Media':'komunikasi', 'Konsumen Nonprimer':'konsumen-nonprimer',
                'Konsumen Primer':'konsumen-primer', 'Properti & Real Estat':'properti', Teknologi:'teknologi', Utilitas:'utilitas'
            }[issuer.sector];
            if (sector) {
                const image = portraitImage(`emiten-${sector}.svg`, 'issuer-sector-icon');
                image.loading = 'eager';
                image.hidden = true;
                image.onload = () => { symbol.querySelector('svg')?.remove(); image.hidden = false; };
                symbol.append(image);
            }
        }
        return symbol;
    }

    function stockChangeText(stock) {
        const amount = Number(stock.dailyChangeRaw ?? (Number(stock.currentPriceRaw) - Number(stock.previousCloseRaw)));
        const percent = Number(stock.dailyChangePercent);
        return `${amount > 0 ? '+' : ''}${Number.isFinite(amount) ? amount.toLocaleString('id-ID', {maximumFractionDigits: 2}) : '—'} (${percent > 0 ? '+' : ''}${Number.isFinite(percent) ? percent.toFixed(2) : '—'}%)`;
    }

    function stockSparkline(stock) {
        const points = (stock.sparkline || []).filter(point => Number.isFinite(Number(point.price)) && Number.isFinite(Number(point.timestamp)));
        if (points.length < 2) return '';
        const prices = points.map(point => Number(point.price)), low = Math.min(...prices), high = Math.max(...prices), spread = high - low || 1;
        const start = Number(points[0].timestamp), end = Number(points[points.length - 1].timestamp), duration = end - start || 1;
        const y = price => 32 - (price - low) / spread * 28;
        const path = points.map((point, i) => `${i ? 'L' : 'M'}${((Number(point.timestamp) - start) / duration * 76).toFixed(2)},${y(Number(point.price)).toFixed(2)}`).join(' ');
        return `<svg viewBox="0 0 76 36" aria-hidden="true"><path d="M0 ${y(prices[0]).toFixed(2)} H76" stroke="var(--text-muted)" stroke-dasharray="6 5" opacity=".5"/><path d="${path}" fill="none" stroke="${Number(stock.dailyChangePercent) < 0 ? 'var(--negative)' : 'var(--positive)'}" stroke-width="1.25" stroke-linejoin="round"/></svg>`;
    }

    function createStockListItem(st, openDetail = () => openInstrumentDetail(st)) {
            const item = document.createElement('div');
            item.className = 'stock-list-item market-stock-row';
            item.dataset.instrumentId = st.id;
            item.instrument = st;
            const changeVal = parseFloat(st.dailyChangePercent);
            const isPos = changeVal >= 0;
            const changeClass = isPos ? 'positive' : 'negative';
            const changeSign = isPos ? '+' : '';
            const isFav = Boolean(st.isWatchlist);

            const symbol = createIssuerLogo(st);
            const info = node('div', 'stock-info');
            const ticker = node('strong', 'stock-ticker', st.ticker);
            const leverage = node('span', 'stock-leverage');
            updateStockLeverageBadge(leverage, st);
            ticker.append(leverage);
            info.append(ticker, node('span', 'stock-name', st.name));
            if (st.isSectorLocked) info.append(node('small', 'stock-lock', '🔒 Lv.' + st.requiredLevel));
            const spark = node('div', 'stock-sparkline');
            spark.innerHTML = stockSparkline(st);
            const quote = node('div', 'stock-quote');
            quote.append(node('strong', 'stock-price', st.currentPrice), node('span', 'change-pill ' + changeClass, stockChangeText(st)));
            item.append(symbol, info, spark, quote);

            item.tabIndex = 0;
            item.setAttribute('role', 'button');
            item.setAttribute('aria-label', `Detail ${st.ticker} ${st.exchange}, ${st.sector}`);
            item.addEventListener('click', (e) => {
                if (e.target.closest('.watchlist-star-btn')) return;
                openDetail();
            });
            item.addEventListener('keydown', event => {
                if (event.target !== item) return;
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDetail(); }
            });
            return item;
    }

    function updateStockLeverageBadge(badge, stock) {
        const limit = Number(stock.maxLeverage);
        badge.hidden = limit !== 2 && limit !== 3;
        badge.textContent = badge.hidden ? '' : `${limit}x`;
        badge.title = badge.hidden ? '' : `Batas leverage ${limit}x`;
    }

    function updateMarketQuotes(providedFresh) {
        try {
            const fresh = providedFresh || (bridge.getInstruments ? JSON.parse(bridge.getInstruments('', '', null, true)) : null);
            if (!Array.isArray(fresh)) throw new Error('Daftar harga belum tersedia');
            if (currentTab === 'pasar') {
                const queryEl = document.getElementById('search-stock-input');
                const exchEl = document.getElementById('filter-exchange-select');
                const secEl = document.getElementById('filter-sector-select');
                const listEl = document.getElementById('filter-list-select');
                const query = queryEl ? queryEl.value.toLowerCase().trim() : '';
                const exchange = exchEl ? exchEl.value : '';
                const sector = secEl ? secEl.value : '';
                const watchlistOnly = listEl ? listEl.value === 'watchlist' : false;
                const filtered = fresh.filter(stock => {
                    const matchQ = !query || stock.ticker.toLowerCase().includes(query) || (stock.name && stock.name.toLowerCase().includes(query));
                    const matchEx = !exchange || stock.exchange === exchange;
                    const matchSec = !sector || (stock.sector && stock.sector.toLowerCase() === sector.toLowerCase());
                    const matchWatch = !watchlistOnly || stock.isWatchlist;
                    return matchQ && matchEx && matchSec && matchWatch;
                });
                renderMarketHighlights(filtered);
            }
            document.querySelectorAll('#stock-list-container .stock-list-item, #home-market-list .stock-list-item, .index-stock-list .stock-list-item').forEach(row => {
                const stock = row.instrument;
                if (!stock) return;
                const latest = fresh.find(item => item.id === stock.id);
                if (!latest) return;
                Object.assign(stock, latest);
                const leverage = row.querySelector('.stock-leverage');
                if (leverage) updateStockLeverageBadge(leverage, stock);
                const priceEl = row.querySelector('.stock-price');
                if (priceEl && priceEl.textContent !== stock.currentPrice) priceEl.textContent = stock.currentPrice;
                const spark = row.querySelector('.stock-sparkline');
                if (spark) {
                    const svg = stockSparkline(stock);
                    if (spark.dataset.signature !== svg) { spark.innerHTML = svg; spark.dataset.signature = svg; }
                }
                const change = row.querySelector('.change-pill');
                if (change) {
                    const isPos = Number(stock.dailyChangePercent) >= 0;
                    const targetClass = isPos ? 'change-pill positive' : 'change-pill negative';
                    if (change.className !== targetClass) change.className = targetClass;
                    const targetText = row.classList.contains('market-stock-row') ? stockChangeText(stock) : `${isPos ? '+' : ''}${stock.dailyChangePercent}%`;
                    if (change.textContent !== targetText) change.textContent = targetText;
                }
            });
            if (bridge.getIndices && ['beranda', 'pasar'].includes(currentTab)) {
                try {
                    const freshIndices = JSON.parse(bridge.getIndices());
                    if (Array.isArray(freshIndices)) {
                        freshIndices.forEach(idx => {
                            const card = document.querySelector(`.index-card[data-ticker="${idx.ticker}"]`);
                            if (card) {
                                const valEl = card.querySelector('strong');
                                if (valEl) valEl.textContent = idx.value;
                                const chgEl = card.querySelector('.index-change-val');
                                if (chgEl) {
                                    chgEl.textContent = idx.changePercent || '';
                                    chgEl.style.color = idx.up ? 'var(--positive)' : 'var(--negative)';
                                }
                            }
                        });
                    }
                } catch (idxErr) {}
            }
            document.getElementById('quote-update-warning')?.remove();
        } catch (error) {
            if (!document.getElementById('quote-update-warning')) {
                const warning = node('p','notice','Harga belum diperbarui. Angka terakhir tetap ditampilkan; pembaruan akan dicoba kembali.');
                warning.id = 'quote-update-warning'; warning.setAttribute('role','status');
                document.querySelector('main').prepend(warning);
            }
        }
    }

    function node(tag, className = '', text = '') {
        const el = document.createElement(tag); el.className = className; el.textContent = text; return el;
    }
    function pageHeading(view, title, subtitle) {
        const heading = node('div', 'page-heading'); const group = node('div');
        group.append(node('span', 'eyebrow', subtitle), node('h1', '', title)); heading.append(group); view.append(heading);
    }
    function metricCard(parent, title, value, caption = '') {
        const card = node('section', 'card wealth-hero');
        card.append(node('div', 'eyebrow', title), node('div', 'metric-hero', value));
        if (caption) card.append(node('p', 'hero-caption', caption)); parent.append(card); return card;
    }
    function emptyState(parent, title, detail) {
        const el = node('div', 'empty-state'); el.append(node('strong','',title),node('p','',detail)); parent.append(el);
    }
    function loadHomeMarket() {
        if (currentTab !== 'beranda' || flowPanel || nativeCalendarVisible) return;
        if (deferViewRead(loadHomeMarket)) return;
        const list = document.getElementById('home-market-list'); list.replaceChildren();
        try {
            const stocks = JSON.parse(bridge.getInstruments('', '', null, true));
            const watched = stocks.filter(s => s.isWatchlist);
            (watched.length ? watched : stocks).slice(0, 3).forEach(stock => list.append(createStockListItem(stock)));
            if (!stocks.length) emptyState(list,'Pasar belum tersedia','Coba buka kembali menu Pasar.');
        } catch (error) { emptyState(list,'Pantauan belum dimuat','Buka Pasar untuk mencoba kembali.'); }
    }

    function portfolioAssetDate() {
        const timestamp = Number(latestSnapshot?.clock?.timestamp);
        return timestamp > 0 ? new Date(timestamp).toLocaleDateString('id-ID', {
            dateStyle: 'medium', timeZone: 'Asia/Jakarta'
        }) + ' · waktu game' : '';
    }

    function loadAsetView(highlightAccount = false) {
        if (deferViewRead(loadAsetView, highlightAccount)) return;
        refreshSnapshot();
        document.querySelectorAll('#portfolio-data-status, [data-portfolio-load-error]').forEach(el => el.remove());
        const posContainer = document.getElementById('portfolio-positions-list');
        posContainer.replaceChildren();
        document.getElementById('asset-tools')?.remove();
        let summary = document.getElementById('asset-summary') || document.getElementById('portfolio-summary-card') || (views.aset && views.aset.querySelector('.card'));
        if (!summary) {
            summary = node('div', 'card asset-overview');
            summary.id = 'asset-summary';
            if (views.aset) views.aset.prepend(summary);
        } else {
            summary.id = 'asset-summary';
            summary.replaceChildren();
            summary.className = 'asset-overview';
        }
        const categoryHost = views.aset.querySelector('#portfolio-categories') || node('section', 'card portfolio-categories');
        categoryHost.id = 'portfolio-categories';
        if (!categoryHost.isConnected) views.aset.append(categoryHost);
        const positionsSection = posContainer.closest('.card');
        const pageHeading = views.aset.querySelector('.page-heading');
        if (pageHeading) {
            pageHeading.after(summary, positionsSection, categoryHost);
        } else {
            views.aset.append(summary, positionsSection, categoryHost);
        }
        let activePortfolioCategory = null;
        if (!currentAccount || !bridge.getPortfolio) {
            summary.textContent = 'Portofolio domain belum tersedia pada pratinjau ini.'; return;
        }
        try {
            if (latestSnapshot && latestSnapshot.tradingAccounts && latestSnapshot.tradingAccounts.length > 1) {
                const accSelect = document.createElement('select');
                accSelect.setAttribute('aria-label','Akun portofolio');
                accSelect.className = 'input-field';
                accSelect.style.marginBottom = '12px';
                latestSnapshot.tradingAccounts.forEach(a => {
                    const opt = document.createElement('option');
                    opt.value = a.id;
                    opt.textContent = `Akun: ${a.name} (${a.type === 'CLIENT' ? 'Klien' : 'Pribadi'})`;
                    if (currentAccount && currentAccount.id === a.id) opt.selected = true;
                    accSelect.appendChild(opt);
                });
                accSelect.onchange = () => {
                    const chosen = latestSnapshot.tradingAccounts.find(x => x.id === accSelect.value);
                    if (chosen) {
                        currentAccount = { id: chosen.id, name: chosen.name, type: chosen.type };
                        showGameToast('info', 'Akun Aktif Beralih', `Sekarang mengelola ${chosen.name} (${chosen.type === 'CLIENT' ? 'Akun Klien' : 'Akun Pribadi'}).`);
                        loadAsetView(true);
                    }
                };
                summary.appendChild(accSelect);
                if (highlightAccount) accSelect.focus({ preventScroll: true });
            }

            let portfolio = null;
            let portfolioError = null;
            try {
                portfolio = JSON.parse(bridge.getPortfolio(currentAccount.id));
                if (!portfolio || !portfolio.success) throw new Error(portfolio?.message || 'Snapshot akun gagal');
            } catch (error) {
                portfolioError = error;
            }
            summary.dataset.portfolioLoaded = portfolioError ? 'false' : 'true';
            if (portfolioError) {
                summary.textContent = 'Ringkasan nilai dan kas belum tersedia karena data portofolio gagal dimuat.';
                emptyState(posContainer, 'Portofolio belum dapat dimuat', 'Coba muat ulang; data ini berbeda dari keadaan tanpa posisi.');
            } else {
                const accountName = portfolio.accountName || (portfolio.accountType === 'CLIENT' ? 'Akun klien' : 'Akun pribadi');
                const accountValue = metricCard(summary, 'Nilai aset bersih · ' + accountName,
                    portfolio.netWorth || (portfolio.accountType === 'PERSONAL' ? latestSnapshot.personalAccount.netWorth : 'Belum tersedia'));
                accountValue.classList.add('portfolio-asset-hero');
                accountValue.append(node('p', 'portfolio-asset-date', portfolioAssetDate()));
                if (highlightAccount && currentTab === 'aset' && !flowPanel) {
                    playUiAccent(accountValue);
                }
                const allocation = node('section'); allocation.append(node('h2','card-title','Komposisi Aset'));
                flowText(allocation,'Kas Tunai',portfolio.cashValueIdr);
                flowText(allocation,'Investasi Saham',portfolio.positionsValueIdr);
                if (portfolio.totalUnrealizedPnL) {
                    flowText(allocation, 'Laba/Rugi Mengambang', portfolio.totalUnrealizedPnL);
                }
                if (portfolio.totalRealizedPnL) {
                    flowText(allocation, 'Keuntungan Terealisasi', portfolio.totalRealizedPnL);
                }
                if (portfolio.positionsSharePercent != null) {
                    const pctSaham = Math.round(Number(portfolio.positionsSharePercent) || 0);
                    const pctKas = Math.max(0, 100 - pctSaham);
                    const pctLabel = node('div', '', `Porsi Saham: ${pctSaham}% · Kas: ${pctKas}%`);
                    pctLabel.style.fontSize = '0.78rem';
                    pctLabel.style.color = 'var(--text-secondary)';
                    pctLabel.style.marginBottom = '6px';
                    allocation.append(pctLabel);

                    const bar = node('div','allocation-bar'); bar.setAttribute('role','img'); bar.setAttribute('aria-label',`${portfolio.positionsSharePercent}% aset berupa posisi saham`);
                    const fill = node('span'); fill.style.width = `${Math.max(0,Math.min(100,Number(portfolio.positionsSharePercent)))}%`; bar.append(fill); allocation.append(bar);
                }
                flowText(allocation,'Kewajiban',portfolio.liabilities);
                const extra = node('details','portfolio-balance-details');
                const balance = node('div','card portfolio-asset-split');
                extra.append(node('summary','','Rincian aset dan dompet'), balance);
                summary.append(extra);
                const wallets = node('section');
                wallets.id = 'portfolio-wallets-card';
                wallets.append(node('h2','card-title','Dompet IDR & USD'));
                const accLabel = currentAccount ? (currentAccount.type === 'CLIENT' ? `Akun Klien (${currentAccount.name})` : (currentAccount.name || 'Akun Pribadi')) : 'Akun Pribadi';
                flowText(wallets, `Nilai Bersih ${accLabel}`, portfolio.netWorth || 'Belum tersedia');
                for (const currency of ['IDR', 'USD']) {
                    const cash = portfolio.cash[currency];
                    flowText(wallets, `${currency} Total`, cash.total);
                    flowText(wallets, `${currency} Tersedia`, cash.available);
                    flowText(wallets, `${currency} Tertahan`, cash.reserved);
                }
                if (bridge.previewFx && bridge.confirmFx) {
                    const buyUsd = flowButton(wallets, 'Beli USD', () => openFxForm());
                    buyUsd.id = 'portfolio-buy-usd';
                }
                const btnAlloc = node('button', 'btn-secondary', 'Lihat Rincian Dana Tertahan');
                btnAlloc.style.width = '100%';
                btnAlloc.style.marginTop = '8px';
                btnAlloc.style.minHeight = '48px';
                btnAlloc.onclick = () => openReservedCashAllocationModal();
                wallets.append(btnAlloc);
                balance.append(allocation,wallets);

                const activePositions = (portfolio.positions || []).filter(p => Number(p.quantity) > 0);
                if (!activePositions.length) {
                    renderPortfolioEmpty(posContainer);
                } else {
                    posContainer.replaceChildren(...activePositions.map(renderPositionCard));
                }
            }

            // N11/N17: satu peta route kategori eksplisit; membuka kategori hanya navigasi.
            document.getElementById('asset-tools')?.remove();
            const categories = [
                { id: 'saham-order', title: 'Saham & Order', desc: 'Posisi saham, order aktif, dan riwayat transaksi saham', icon: '📈', routes: [
                    { id: 'order-history', label: 'Order aktif & riwayat', run: () => openPortfolioOrders() },
                    { id: 'corporate-actions', label: 'Hak Pemegang Saham', run: () => openShareholderRights() }
                ] },
                { id: 'dompet-valuta', title: 'Dompet & Valuta', desc: 'Saldo IDR/USD, dana tertahan, pertukaran valuta, dan riwayat kas', icon: '💵', routes: [
                    { id: 'fx', label: 'Tukar IDR / USD', run: () => openFxForm() },
                    { id: 'account-ledger', label: 'Riwayat kas & transaksi akun', run: () => openTransactionHistoryModal() }
                ] },
                { id: 'investasi-lain', title: 'Investasi Lain', desc: 'Reksa dana, obligasi, deposito, dan komoditas', icon: '🏛️', routes: [
                    { id: 'my-funds', label: 'Reksa dana saya', run: () => openMyMutualFundsModal() },
                    { id: 'multi-assets', label: 'Obligasi, deposito & komoditas', run: () => openMultiAssets() }
                ] },
                { id: 'kewajiban-proteksi', title: 'Kewajiban & Proteksi', desc: 'Pinjaman, margin, perlindungan, dan laporan kepatuhan', icon: '🛡️', routes: [
                    { id: 'loans', label: 'Utang & pinjaman tenor', run: () => openLoansModal() },
                    { id: 'turnaround', label: 'Restrukturisasi darurat', run: () => executeBailoutAction() },
                    { id: 'risk', label: 'Fasilitas margin & risiko', run: () => openRiskModal() },
                    { id: 'insurance', label: 'Asuransi portofolio', run: () => openPortfolioInsuranceModal() },
                    { id: 'tax', label: 'Audit pajak & kepatuhan', run: () => openTaxAuditModal() },
                    { id: 'wealth', label: 'Rincian kekayaan bersih konsolidasi', run: () => openConsolidatedWealthModal() }
                ] }
            ];
            const categoryChildren = {
                'investasi-lain': [
                    { id: 'reksa-dana', title: 'Reksa Dana', desc: 'Kepemilikan unit/NAB dan transaksi akun terpilih', routes: ['my-funds'] },
                    { id: 'obligasi-deposito-komoditas', title: 'Obligasi, Deposito & Komoditas', desc: 'Produk investasi non-ekuitas di katalog multi-aset', routes: ['multi-assets'] }
                ],
                'kewajiban-proteksi': [
                    { id: 'pinjaman-cicilan', title: 'Pinjaman & Cicilan', desc: 'Pinjaman tenor, agunan, jadwal, dan restrukturisasi', routes: ['loans','turnaround'] },
                    { id: 'margin-proteksi', title: 'Margin & Proteksi', desc: 'Margin health, pinjaman saham, dan asuransi yang berlaku', routes: ['risk','insurance'] },
                    { id: 'pajak-laporan', title: 'Pajak & Laporan', desc: 'Audit, ledger, dan laporan kepatuhan akun', routes: ['tax','wealth'] }
                ]
            };
            const catSection = categoryHost;
            const renderCategoryLanding = () => {
                summary.style.display = '';
                if (document.getElementById('portfolio-workspace')) document.getElementById('portfolio-workspace').hidden = false;
                posContainer.style.display = '';
                if (positionsSection) positionsSection.style.display = '';
                activePortfolioCategory = null;
                catSection.dataset.view = 'landing';
                catSection.removeAttribute('data-category-id');
                catSection.replaceChildren(node('h2', 'card-title', 'Kategori Portofolio'));
                categories.forEach(cat => {
                    const button = node('button', 'category-launcher-item');
                    button.type = 'button';
                    button.dataset.categoryId = cat.id;
                    button.setAttribute('aria-label', `${cat.title}: ${cat.desc}`);
                    button.setAttribute('aria-expanded', 'false');
                    const body = node('span', 'cat-body');
                    body.append(node('strong', '', cat.title), node('small', '', cat.desc));
                    button.append(
                        node('span', 'cat-icon', cat.icon),
                        body,
                        node('span', 'cat-chevron', '›')
                    );
                    button.addEventListener('click', () => categoryChildren[cat.id]
                        ? renderSubcategoryPage(cat)
                        : renderCategoryPage(cat, cat.routes));
                    catSection.append(button);
                });
            };
            const addCategoryBack = (label, onBack) => {
                const back = node('button', 'portfolio-category-back', `‹  ${label}`);
                back.type = 'button';
                back.setAttribute('aria-label', label);
                back.addEventListener('click', onBack);
                return back;
            };
            const restoreCategoryScroll = () => {
                document.querySelector('.app-scroll').scrollTop = scrollPositions.aset || 0;
            };
            const createCategoryAccHero = () => {
                const accHero = node('div', 'card portfolio-category-account');
                const accName = currentAccount ? (currentAccount.type === 'CLIENT' ? 'Klien: ' + currentAccount.name : (currentAccount.name || 'Pribadi')) : 'Pribadi';
                const availCash = portfolio?.cash?.IDR?.available || 'Belum tersedia';
                const identity = node('div');
                identity.append(node('small','','Konteks Akun'),node('strong','',accName));
                const cash = node('div');
                cash.append(node('small','','Kas Tersedia'),node('strong','',availCash));
                accHero.append(identity,cash);
                return accHero;
            };
            const renderSubcategoryPage = cat => {
                summary.style.display = 'none';
                if (document.getElementById('portfolio-workspace')) document.getElementById('portfolio-workspace').hidden = true;
                posContainer.style.display = 'none';
                if (positionsSection) positionsSection.style.display = 'none';
                activePortfolioCategory = cat.id;
                catSection.dataset.view = 'category';
                catSection.dataset.categoryId = cat.id;
                catSection.removeAttribute('data-subcategory-id');
                catSection.replaceChildren(
                    addCategoryBack('Kembali ke Portofolio', () => {
                        renderCategoryLanding();
                        restoreCategoryScroll();
                        catSection.querySelector(`.category-launcher-item[data-category-id="${cat.id}"]`)?.focus({preventScroll:true});
                    }),
                    createCategoryAccHero(),
                    node('h2', 'card-title', cat.title),
                    node('p', 'portfolio-category-description', cat.desc)
                );
                categoryChildren[cat.id].forEach(child => {
                    const button = node('button', 'category-launcher-item');
                    button.type = 'button';
                    button.dataset.subcategoryId = child.id;
                    button.setAttribute('aria-label', `${child.title}: ${child.desc}`);
                    button.setAttribute('aria-expanded', 'false');
                    const body = node('span', 'cat-body');
                    body.append(node('strong', '', child.title), node('small', '', child.desc));
                    button.append(body, node('span', 'cat-chevron', '›'));
                    button.addEventListener('click', () => renderCategoryPage(
                        cat, child.routes.map(id => cat.routes.find(route => route.id === id)), child));
                    catSection.append(button);
                });
                catSection.querySelector('.portfolio-category-back').focus({preventScroll:true});
                const main = document.querySelector('.app-scroll');
                main.scrollTop = Math.min(main.scrollTop, catSection.offsetTop);
            };
            const renderCategoryPage = (cat, routes, subcategory = null) => {
                summary.style.display = 'none';
                if (document.getElementById('portfolio-workspace')) document.getElementById('portfolio-workspace').hidden = true;
                posContainer.style.display = 'none';
                if (positionsSection) positionsSection.style.display = 'none';
                activePortfolioCategory = cat.id;
                catSection.dataset.view = 'category';
                catSection.dataset.categoryId = cat.id;
                if (subcategory) catSection.dataset.subcategoryId = subcategory.id;
                else catSection.removeAttribute('data-subcategory-id');
                catSection.replaceChildren();
                const onBack = () => {
                    if (subcategory || categoryChildren[cat.id]) {
                        renderSubcategoryPage(cat);
                        if (subcategory) catSection.querySelector(`.category-launcher-item[data-subcategory-id="${subcategory.id}"]`)?.focus({preventScroll:true});
                        else catSection.querySelector('.category-launcher-item')?.focus({preventScroll:true});
                    } else {
                        renderCategoryLanding();
                        restoreCategoryScroll();
                        catSection.querySelector(`.category-launcher-item[data-category-id="${cat.id}"]`)?.focus({preventScroll:true});
                    }
                };
                catSection.append(
                    addCategoryBack(categoryChildren[cat.id] ? `Kembali ke ${cat.title}` : 'Kembali ke Portofolio', onBack),
                    createCategoryAccHero(),
                    node('h2', 'card-title', subcategory?.title || cat.title),
                    node('p', 'portfolio-category-description', subcategory?.desc || cat.desc)
                );
                routes.forEach(route => {
                    const button = node('button', 'portfolio-category-route');
                    button.append(node('span', 'portfolio-route-label', route.label), node('span', 'cat-chevron', '›'));
                    button.type = 'button';
                    button.dataset.portfolioRoute = route.id;
                    button.addEventListener('click', route.run);
                    catSection.append(button);
                });
                catSection.querySelector('.portfolio-category-back').focus({preventScroll:true});
                const main = document.querySelector('.app-scroll');
                main.scrollTop = Math.min(main.scrollTop, catSection.offsetTop);
            };
            renderCategoryLanding();
            renderPortfolioActivity(currentAccount.id, portfolio, positionsSection);
            if (portfolioError) {
                const errorMessage = node('p', 'notice', `Portofolio gagal dimuat: ${portfolioError.message}`);
                errorMessage.setAttribute('role', 'alert');
                const retry = node('button', 'btn-primary', 'Coba muat ulang portofolio');
                retry.type = 'button';
                retry.addEventListener('click', () => loadAsetView());
                errorMessage.dataset.portfolioLoadError = 'true';
                retry.dataset.portfolioLoadError = 'true';
                pageHeading?.after(errorMessage, retry);
            }
        } catch (error) { summary.textContent = 'Portofolio gagal dimuat: ' + error.message; }
    }

    function openPortfolioOrders() {
        refreshSnapshot();
        if (latestSnapshot && latestSnapshot.recoveryRequired) return;
        const panel = showFlow('Order Aktif & Riwayat');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Akun', currentAccount ? `${currentAccount.name} (${currentAccount.id})` : 'Belum tersedia');
        if (!bridge.getOrders || !currentAccount) { flowText(panel, 'Riwayat', 'Riwayat transaksi belum tersedia.'); return; }
        
        const filterControls = node('div', 'filter-chips');
        filterControls.style.marginBottom = '12px';
        const labelActive = node('label');
        const activeOnly = document.createElement('input'); activeOnly.type = 'checkbox'; activeOnly.checked = true;
        labelActive.append(activeOnly, document.createTextNode(' Hanya order aktif'));
        filterControls.append(labelActive);
        panel.append(filterControls);

        const list = document.createElement('div');
        list.className = 'order-history-list';
        panel.append(list);

        const render = () => {
            list.replaceChildren();
            try {
                const orders = JSON.parse(bridge.getOrders(currentAccount.id, activeOnly.checked));
                if (!orders.length) {
                    emptyState(list, 'Belum ada order', activeOnly.checked ? 'Tidak ada order yang sedang aktif saat ini.' : 'Belum ada riwayat transaksi order.');
                    return;
                }
                orders.forEach(order => {
                    const card = node('article', 'card order-history-card');
                    card.style.marginBottom = '10px';
                    card.style.border = '1px solid var(--border)';
                    card.style.borderRadius = '10px';
                    card.style.padding = '12px 14px';

                    const isBuy = order.side === 'BUY';
                    const sidePillClass = isBuy ? 'badge-available' : 'badge-pledged';
                    const sideLabel = isBuy ? 'BELI' : 'JUAL';
                    const statusLabel = formatOrderStatus(order.status);

                    const topRow = node('div', 'flex-row');
                    topRow.style.justifyContent = 'space-between';
                    topRow.style.marginBottom = '6px';
                    topRow.innerHTML = `
                        <div style="display:flex; align-items:center; gap:8px;">
                            <strong style="font-size:1rem; color:var(--text);">${order.instrumentId}</strong>
                            <span class="${sidePillClass}" style="font-size:0.75rem; font-weight:700;">${sideLabel}</span>
                        </div>
                        <span class="badge-status" style="font-size:0.75rem;">${statusLabel}</span>
                    `;
                    card.append(topRow);

                    const infoRow = node('div');
                    infoRow.style.fontSize = '0.85rem';
                    infoRow.style.color = 'var(--text-secondary)';
                    infoRow.style.marginBottom = '8px';
                    infoRow.textContent = `Terisi: ${order.filledQuantity ?? 0} / ${order.quantity} saham · ${order.type === 'LIMIT' ? (formatOrderLimitPrice(order) || 'Harga limit tidak tersedia') : order.type}`;
                    card.append(infoRow);

                    const btnRow = node('div');
                    btnRow.style.display = 'flex';
                    btnRow.style.gap = '8px';

                    const btnReceipt = node('button', 'btn-secondary', 'Lihat Rincian');
                    btnReceipt.style.flex = '1';
                    btnReceipt.style.minHeight = '48px';
                    btnReceipt.onclick = () => {
                        activeRequestId = order.requestId;
                        orderDraft = null;
                        orderPreview = null;
                        showOrderReceipt(order);
                    };

                    const btnStock = node('button', 'btn-secondary', 'Buka di Pasar');
                    btnStock.style.flex = '1';
                    btnStock.style.minHeight = '48px';
                    btnStock.onclick = () => {
                        try {
                            const stocks = JSON.parse(bridge.getInstruments('', '', null, true));
                            const target = stocks.find(s => s.id === order.instrumentId || s.ticker === order.instrumentId);
                            if (target) {
                                openInstrumentDetail(target);
                            } else {
                                showGameToast('info', 'Saham Pasar', `Membuka pasar untuk ${order.instrumentId}`);
                                switchTab('pasar');
                            }
                        } catch(e) {
                            switchTab('pasar');
                        }
                    };

                    btnRow.append(btnReceipt, btnStock);
                    card.append(btnRow);
                    list.append(card);
                });
            } catch (error) { flowText(list, 'Riwayat gagal dimuat', error.message); }
        };
        activeOnly.addEventListener('change', render); render();
    }

    let currentFirmaSubtab = 'usaha';
    let collectionFilterCategory = 'ALL';
    let collectionFilterOwnership = 'ALL';

    function loadFirmaView(activeSubtab) {
        if (['usaha', 'koleksi', 'dana', 'hak-saham'].includes(activeSubtab)) currentFirmaSubtab = activeSubtab;
        const waiting = deferViewRead(loadFirmaView, ...arguments);
        if (waiting && currentFirmaSubtab !== 'usaha') return;
        if (!waiting) refreshSnapshot();
        const companies = latestSnapshot?.companySummaries;
        const view = views.firma;
        const overview = document.getElementById('career-overview');
        if (overview) {
            overview.replaceChildren();
            if (latestSnapshot?.career) {
                metricCard(overview, 'Jabatan saat ini', latestSnapshot.career.title, `Hari ${latestSnapshot.career.days} · Reputasi ${latestSnapshot.career.reputation}/100`);
            }
            const links = node('div', 'hub-links');
            flowButton(links, 'Misi Periodik', () => openPeriodicMissionsModal());
            flowButton(links, 'Liga & Rival', () => openLeagueAndRivalModal());
            flowButton(links, 'Level & pencapaian', openAchievementsModal);
            flowButton(links, 'Profil Saya & Statistik Lengkap', () => openPlayerProfileModal());
            overview.append(links);
            if (!waiting) appendPrestigeSection(overview);
        }
        let subnav = view.querySelector('.firma-subnav');
        let content = document.getElementById('firma-subtab-content');

        if (!subnav || !content) {
            view.replaceChildren();
            pageHeading(view, 'Karier', 'Tujuan, usaha dan mandat');
            subnav = document.createElement('div');
            subnav.className = 'firma-subnav';
            subnav.innerHTML = `
                <button class="subtab-pill" id="firma-subtab-usaha" data-firma-subtab="usaha">Usaha Saya</button>
                <button class="subtab-pill" id="firma-subtab-koleksi" data-firma-subtab="koleksi">Koleksi</button>
                <button class="subtab-pill" id="firma-subtab-dana" data-firma-subtab="dana">Kelola Dana</button>
            `;
            content = document.createElement('div');
            content.id = 'firma-subtab-content';
            view.append(subnav, content);
        }

        if (!subnav.querySelector('[data-firma-subtab="hak-saham"]')) {
            const rights = node('button','subtab-pill','Hak Pemegang Saham');
            rights.type = 'button';
            rights.dataset.firmaSubtab = 'hak-saham';
            subnav.append(rights);
        }
        const btnUsaha = subnav.querySelector('#firma-subtab-usaha');
        const btnKoleksi = subnav.querySelector('#firma-subtab-koleksi');
        if (btnUsaha && Array.isArray(companies)) {
            btnUsaha.textContent = `🏢 Usaha (${companies.length})`;
        }
        if (btnKoleksi && !waiting) {
            if (bridge.getCollections) {
                try {
                    const colData = JSON.parse(bridge.getCollections() || '{}');
                    const list = Array.isArray(colData) ? colData : (colData.collections || []);
                    const ownedCount = list.filter(x => x.isOwned).length;
                    btnKoleksi.textContent = `💎 Koleksi (${ownedCount})`;
                } catch(e) {}
            }
        }

        const previousSubtab = subnav.querySelector('.subtab-pill.active')?.dataset.firmaSubtab;
        subnav.querySelectorAll('.subtab-pill').forEach(btn => {
            const isTarget = btn.getAttribute('data-firma-subtab') === currentFirmaSubtab;
            btn.classList.toggle('active', isTarget);
            btn.setAttribute('aria-pressed', String(isTarget));
        });

        content.replaceChildren();

        if (currentFirmaSubtab === 'usaha') {
            renderFirmaUsahaSection(content, companies, waiting);
        } else if (currentFirmaSubtab === 'koleksi') {
            renderCollectionsGallery(content, false);
        } else if (currentFirmaSubtab === 'dana') {
            renderFirmaDanaSection(content);
        } else if (currentFirmaSubtab === 'hak-saham') {
            renderShareholderRights(content, () => loadFirmaView('hak-saham'));
        }
        if (currentTab === 'firma' && !flowPanel && previousSubtab && previousSubtab !== currentFirmaSubtab) {
            playUiEntrance(content, 160);
        }
    }

    function companyCashflowLabel(report) {
        return report ? `${Number(report.netCashflow) > 0 ? '+' : ''}${formatMoney(report.netCashflow)}` : null;
    }

    function companyDataDate() {
        const clock = latestSnapshot?.clock;
        return clock ? `${clock.date}, ${clock.time.replace(/\s*WIB$/i, "")} WIB` : null;
    }

    function updateCompanySummary(panel, company) {
        const values = {
            cash: formatMoney(company.cash),
            cashflow: companyCashflowLabel(company.latestOperations) || 'Belum ada laporan',
            personalCash: latestSnapshot?.personalAccount?.cash?.IDR?.available || '––',
            netWorth: latestSnapshot?.personalAccount?.netWorth || '––',
            arrears: formatMoney(company.payrollArrears),
            funding: formatMoney(company.operatingFundingGap),
            shortfall: company.fundingShortfallSince || 'Kas cukup pada operasi terakhir atau tanggal belum tercatat',
            date: companyDataDate() || '––'
        };
        panel.querySelectorAll('[data-company-summary]').forEach(value => {
            value.textContent = values[value.dataset.companySummary];
            if (value.dataset.companySummary === 'cashflow') {
                const label = value.previousElementSibling;
                const raw = Number(company.latestOperations?.netCashflow);
                const icon = raw > 0 ? 'icon_profit_day.svg' : raw < 0 ? 'icon_loss_day.svg' : '';
                if (label.dataset.cashflowIcon !== icon) {
                    label.dataset.cashflowIcon = icon;
                    label.querySelector('img')?.remove();
                    if (icon) label.prepend(portraitImage(icon));
                }
            }
        });
    }

    function renderFirmaUsahaSection(container, companies, waiting) {
        const compSection = document.createElement('section');
        compSection.className = 'card';
        const compTitle = document.createElement('h2');
        compTitle.className = 'card-title';
        compTitle.textContent = 'Perusahaan operasional & anak usaha';
        compSection.append(compTitle, portraitImage('bisnis-pelabuhan.webp', 'portrait-banner company-banner'));
        if (Array.isArray(companies)) {
                const comps = companies;
                if (comps.length === 0) {
                    const empty = node('div', 'empty-state');
                    empty.append(
                        node('strong', '', 'Belum memiliki perusahaan operasional'),
                        node('p', '', 'Modal awal mulai Rp 25 juta.')
                    );
                    const createCta = node('button', 'btn-primary', '+ Dirikan Perusahaan Baru');
                    createCta.type = 'button';
                    createCta.style.marginTop = '12px';
                    createCta.onclick = () => openFoundCompanyModal();
                    empty.append(createCta);
                    compSection.append(empty);
                } else {
                    const foundBtn = node('button', 'btn-primary', '+ Dirikan Perusahaan Baru');
                    foundBtn.type = 'button';
                    foundBtn.style.marginBottom = '14px';
                    foundBtn.onclick = () => openFoundCompanyModal();
                    compSection.append(foundBtn);

                    comps.forEach(c => {
                        const cCard = document.createElement('article');
                        cCard.className = 'card company-summary-card';
                        cCard.setAttribute('data-company-id', c.id);

                        const sectorKey = (c.sector || c.sectorModel || '').toUpperCase();
                        const sectorLabelMap = {
                            'MANUFAKTUR': 'Manufaktur & Produksi',
                            'RITEL': 'Ritel & Distribusi',
                            'CONSUMER': 'Ritel & Konsumer',
                            'JASA': 'Jasa & Konsultasi',
                            'FINANCIAL': 'Keuangan & Finansial',
                            'ENERGY': 'Energi & Sumber Daya',
                            'TECHNOLOGY': 'Teknologi & Digital'
                        };
                        const sectorIndo = sectorLabelMap[sectorKey] || c.sector || 'Usaha Operasional';

                        const identity = node('div', 'company-card-identity');
                        const title = node('div', 'company-card-title');
                        title.append(node('h3', '', c.name), node('span', 'eyebrow', sectorIndo));
                        identity.append(companyArt(sectorKey), title);
                        const meta = node('div', 'section-heading company-card-status');
                        meta.append(
                            node('span', 'badge', c.level == null ? 'Level 1' : `Level ${c.level}`),
                            node('span', 'badge-status', c.insolvency?.status === 'CLOSED' ? 'Ditutup'
                                : c.insolvency ? 'Dalam penyelesaian' : c.isHalted ? 'Tersuspensi' : 'Operasional Normal')
                        );
                        const metrics = node('div', 'company-card-metrics');
                        flowText(metrics, 'Kas operasional', formatMoney(c.cash));
                        flowText(metrics, 'Arus kas bersih · hari terakhir', companyCashflowLabel(c.latestOperations) || 'Belum ada laporan');
                        const btnOpen = node('button', 'btn-primary', c.insolvency ? 'Lihat pengajuan pailit' : 'Kelola Usaha');
                        btnOpen.type = 'button';
                        btnOpen.onclick = () => c.insolvency ? openCompanyInsolvency(c, null, false, loadFirmaView) : openCompanyDetailModal(c);
                        cCard.append(identity, meta, metrics, btnOpen);
                        flowText(cCard, 'Data usaha', companyDataDate());
                        compSection.append(cCard);
                    });
                }
        }
        if (!waiting) renderHoldingSection(compSection, companies || []);
        else {
            const status = node('p', 'muted');
            status.setAttribute('role', 'status');
            const timer = setTimeout(() => {
                if (compSection.isConnected && currentTab === 'firma') {
                    status.textContent = 'Memperbarui hasil usaha…';
                    compSection.append(status);
                }
            }, 450);
            clockSyncPromise.then(() => clearTimeout(timer), error => {
                clearTimeout(timer);
                if (!compSection.isConnected || currentTab !== 'firma') return;
                status.textContent = error.message || 'Hasil usaha belum dapat diperbarui.';
                compSection.append(status);
                flowButton(compSection, 'Coba lagi', () => {
                    requestClockSync(!document.hidden).catch(() => {});
                    loadFirmaView();
                });
            });
        }
        container.append(compSection);
    }

    function renderHoldingSection(container, companies) {
        const card = document.createElement('section');
        card.className = 'card';
        card.append(node('h2', 'card-title', 'Holding & anak usaha lintas sektor'));
        flowText(card, 'Kriteria pembentukan', 'Bentuk konglomerasi holding dari 4 sektor usaha. Nikmati fasilitas transfer modal dan dividen internal antar-anak usaha tanpa potongan pajak bursa.');
        let holdings = [];
        try { holdings = bridge.getHoldingCompanies ? JSON.parse(bridge.getHoldingCompanies()) : []; }
        catch (error) { flowText(card, 'Holding gagal dimuat', error.message); }
        if (holdings.length) {
            holdings.forEach(holding => {
                const group = node('article', 'card');
                group.append(node('h3', '', holding.holdingName));
                holding.subsidiaries.forEach(sub => flowText(group, sub.sector, sub.companyName));
                flowButton(group, 'Injeksi modal / tarik dividen internal', () => openHoldingTransferModal(holding));
                card.append(group);
            });
        } else {
            flowText(card, 'Status grup', 'Belum ada holding. Perusahaan harus sudah berdiri sebelum dipilih sebagai anak usaha.');
            const create = document.createElement('button');
            create.className = 'btn-primary';
            create.type = 'button';
            create.textContent = 'Bentuk Holding 4 Sektor';
            create.disabled = companies.length < 4 || !bridge.createHoldingCompany;
            create.onclick = () => openHoldingCreationModal(companies);
            card.append(create);
        }
        container.append(card);
    }

    function openHoldingCreationModal(companies) {
        if (deferViewRead(openHoldingCreationModal, ...arguments)) return;
        const panel = showFlow('Bentuk Holding Perusahaan');
        playUiEntrance(panel);
        flowText(panel, 'Empat sektor wajib', 'Pilih satu anak usaha yang telah berdiri untuk setiap sektor. Satu perusahaan tidak dapat mengisi dua sektor.');
        const name = document.createElement('input');
        name.className = 'input-field';
        name.setAttribute('aria-label', 'Nama holding');
        name.placeholder = 'Nama holding';
        name.value = 'Nusantara Konglomerasi';
        panel.append(name);
        const sectors = [['FINANCIAL','Finansial'],['ENERGY','Energi'],['CONSUMER','Konsumer'],['TECHNOLOGY','Teknologi']];
        const selectors = [];
        for (const [id,label] of sectors) {
            const fieldLabel = document.createElement('label');
            fieldLabel.textContent = `Anak usaha sektor ${label}`;
            const select = document.createElement('select');
            select.className = 'input-field';
            select.setAttribute('aria-label', fieldLabel.textContent);
            select.append(new Option('Pilih perusahaan…',''));
            companies.forEach(company => select.append(new Option(`${company.name} · ${company.sector}`, company.id)));
            panel.append(fieldLabel, select);
            selectors.push({sector:id,select});
        }
        const status = node('p','notice','');
        flowButton(panel,'Bentuk Holding',() => {
            try {
                const values = selectors.map(item => item.select.value);
                if (!name.value.trim() || values.some(value => !value) || new Set(values).size !== 4)
                    throw new Error('Nama dan empat anak usaha berbeda wajib dipilih.');
                const subsidiaries = selectors.map(item => ({sector:item.sector,companyId:item.select.value}));
                const result = JSON.parse(bridge.createHoldingCompany(JSON.stringify({holdingId:`HOLD-${Date.now()}`,holdingName:name.value.trim(),subsidiaries})));
                if (result.success === false) throw new Error(result.message || 'Holding ditolak.');
                playUiAccent(flowText(panel,'Status','Holding terbentuk dan tersimpan.'));
                loadFirmaView('usaha');
            } catch(error) { status.textContent = error.message; }
        });
        panel.append(status);
    }

    function openHoldingTransferModal(holding) {
        if (deferViewRead(openHoldingTransferModal, ...arguments)) return;
        const panel = showFlow('Transfer Modal Holding');
        playUiEntrance(panel);
        flowText(panel,'Ketentuan','Pindahkan kas modal/dividen antar anak usaha. Cadangan payroll harian wajib tersisa.');
        const from = document.createElement('select'), to = document.createElement('select'), kind = document.createElement('select');
        [from,to].forEach(select => {
            select.className = 'input-field';
            holding.subsidiaries.forEach(sub => select.append(new Option(`${sub.sector} · ${sub.companyName}`,sub.companyId)));
        });
        from.setAttribute('aria-label','Perusahaan sumber');
        to.setAttribute('aria-label','Perusahaan tujuan');
        kind.className = 'input-field';
        kind.setAttribute('aria-label','Jenis transfer internal');
        kind.append(new Option('Injeksi modal','CAPITAL_INJECTION'),new Option('Dividen internal','DIVIDEND'));
        const amount = document.createElement('input');
        amount.type='number'; amount.min='1'; amount.step='1'; amount.value='5000000'; amount.className='input-field'; amount.setAttribute('aria-label','Nominal IDR');
        panel.append(from,to,kind,amount);
        const status=node('p','notice','');
        const send = flowButton(panel,'Kirim Transfer Modal',async () => {
            send.disabled = true;
            try {
                if (clockSyncRunning) await clockSyncPromise;
                if (!from.value || !to.value || from.value===to.value || Number(amount.value)<=0) throw new Error('Pilih dua anak usaha berbeda dan nominal positif.');
                const result=JSON.parse(bridge.transferHoldingCapital(JSON.stringify({requestId:generateSafeId('HOLD-TRF'),holdingId:holding.holdingId,fromCompanyId:from.value,toCompanyId:to.value,amount:String(amount.value),transferType:kind.value})));
                if (!result.success) throw new Error(result.message || 'Transfer holding ditolak.');
                const typeLabels = {
                    'CAPITAL_INJECTION': 'Injeksi modal',
                    'DIVIDEND': 'Dividen internal'
                };
                const transferHuman = typeLabels[result.transferType] || result.transferType || 'Transfer internal';
                const receipt = flowText(panel,'Receipt',`${transferHuman} sebesar ${result.amount} terselesaikan antar anak usaha tanpa pajak bursa.`);
                playUiAccent(receipt);
                refreshSnapshot();
            } catch(error) { status.textContent=error.message; }
            finally { send.disabled = false; }
        });
        panel.append(status);
    }

    function openCompanyDetailModal(company, activeSubtab = 'ringkasan') {
        if (deferViewRead(openCompanyDetailModal, ...arguments)) return;
        const panel = showFlow(company.name);
        panel.setAttribute('data-company-detail-id', company.id);
        const detailSectorKey = (company.sector || company.sectorModel || '').toUpperCase();
        const detailSectorMap = {
            'MANUFAKTUR': 'Manufaktur & Produksi',
            'RITEL': 'Ritel & Distribusi',
            'CONSUMER': 'Ritel & Konsumer',
            'JASA': 'Jasa & Konsultasi',
            'FINANCIAL': 'Keuangan & Finansial',
            'ENERGY': 'Energi & Sumber Daya',
            'TECHNOLOGY': 'Teknologi & Digital'
        };
        const detailSectorIndo = detailSectorMap[detailSectorKey] || company.sector || 'Bisnis';
        flowText(panel, 'Unit Usaha Operasional', `${company.name} · Sektor ${detailSectorIndo}`);
        panel.append(companyArt(detailSectorKey));

        const navWrap = document.createElement('div');
        navWrap.className = 'company-local-nav';
        navWrap.style.display = 'flex';
        navWrap.style.gap = '8px';
        navWrap.style.margin = '10px 0 14px';
        navWrap.style.flexWrap = 'wrap';

        const subtabs = [
            { id: 'ringkasan', label: 'Ringkasan' },
            { id: 'tim', label: 'Tim & SDM' },
            { id: 'fasilitas', label: 'Fasilitas & moral' },
            { id: 'keuangan', label: 'Keuangan' }
        ];

        const contentBox = document.createElement('div');
        contentBox.className = 'company-subtab-box';

        function selectCompanySubtab(currentTabId) {
            const changed = navWrap.querySelector('.subtab-pill.active')?.dataset.tabId !== currentTabId;
            navWrap.querySelectorAll('.subtab-pill').forEach(btn => {
                const isActive = btn.dataset.tabId === currentTabId;
                btn.classList.toggle('active', isActive);
                btn.setAttribute('aria-pressed', String(isActive));
            });
            renderCompanySubtabContent(currentTabId);
            if (changed) playUiEntrance(contentBox, 160, 0);
        }

        subtabs.forEach(tab => {
            const btn = document.createElement('button');
            btn.className = 'subtab-pill' + (activeSubtab === tab.id ? ' active' : '');
            btn.dataset.tabId = tab.id;
            btn.textContent = tab.label;
            btn.type = 'button';
            btn.onclick = () => selectCompanySubtab(tab.id);
            btn.setAttribute('aria-pressed', String(activeSubtab === tab.id));
            navWrap.appendChild(btn);
        });
        panel.append(navWrap, contentBox);

        function renderCompanySubtabContent(currentTabId) {
            contentBox.replaceChildren();

            const c = latestSnapshot?.companySummaries?.find(item => item.id === company.id) || company;

            if (currentTabId === 'ringkasan') {
                const card = document.createElement('section');
                card.className = 'card';
                card.innerHTML = `<h2 class="card-title">Ringkasan Operasional Perusahaan</h2>`;
                flowText(card, 'Tingkat skala', `Level ${c.level} (${c.sectorModel || c.sector})`);
                for (const [field, label] of [
                    ['cashflow', 'Arus kas bersih · hari terakhir'], ['personalCash', 'Kas pribadi'],
                    ['cash', 'Kas usaha'], ['netWorth', 'Kekayaan bersih'],
                    ['arrears', 'Tunggakan gaji'], ['funding', 'Dana tambahan untuk operasi berikutnya'],
                    ['shortfall', 'Kekurangan kas sejak'], ['date', 'Data usaha']
                ]) flowText(card, label, '––').querySelector('strong').dataset.companySummary = field;
                updateCompanySummary(card, c);
                const projection = node('details');
                projection.append(node('summary', '', 'Proyeksi pendapatan & biaya'));
                flowText(projection, 'CEO / pimpinan', c.ceoName);
                flowText(projection, 'Pendapatan harian', formatMoney(c.dailyRevenue));
                flowText(projection, 'Gaji harian', formatMoney(c.dailyPayroll));
                flowText(projection, 'Biaya operasional', formatMoney(c.dailyOperatingCost));
                flowText(projection, 'Perkiraan laba bersih', formatMoney(c.dailyNetProfit));
                card.append(projection);

                const upBtn = document.createElement('button');
                upBtn.className = 'btn-primary';
                upBtn.style.marginTop = '12px';
                upBtn.textContent = `Tingkatkan skala ke level ${c.level + 1}`;
                upBtn.onclick = () => {
                    const request = { companyId: c.id, action: 'UPGRADE', workHours: c.workHours || 8, benefitTier: c.benefitTier || 'STANDARD' };
                    reviewCompanyAction(request);
                };
                card.append(upBtn);
                if (Number(c.operatingFundingGap) > 0) {
                    card.append(node('p', 'notice', 'Tunggakan gaji mengurangi kekayaan bersih. Dana tambahan menutup kekurangan saat ini, dan hasil operasi berikutnya mengikuti penjualan serta biaya.'));
                    flowButton(card, 'Tinjau setoran modal', () => openCompanyCapitalModal(c));
                    flowButton(card, 'Tinjau pengajuan pailit', () => openCompanyInsolvency(c));
                }
                contentBox.append(card);

            } else if (currentTabId === 'tim') {
                const card = document.createElement('section');
                card.className = 'card';
                card.innerHTML = `<h2 class="card-title">Divisi SDM & Struktur Organisasi</h2>`;
                flowText(card, 'Total karyawan aktif', `${c.employeeCount || (c.employees ? c.employees.length : 0)} pegawai`);
                flowText(card, 'Pengeluaran payroll', `Rp ${Number(c.dailyPayroll || 0).toLocaleString('id-ID')} / hari`);

                const hireBtn = document.createElement('button');
                hireBtn.className = 'btn-primary';
                hireBtn.style.marginTop = '10px';
                hireBtn.textContent = 'Rekrut pegawai & eksekutif';
                hireBtn.onclick = () => openCompanyStaffModal(c);
                card.append(hireBtn);

                const staffList = document.createElement('div');
                staffList.style.marginTop = '12px';
                let emps = c.employees || [];
                try {
                    if (!clockSyncRunning && bridge.getCompanyStaff) emps = bridgeResult('getCompanyStaff', c.id).employees || [];
                } catch (error) { flowText(staffList, 'Tim & SDM', error.message); }
                if (!emps.length) {
                    flowText(card, 'Staf operasional', 'Belum ada pegawai direkrut. Rekrut staf untuk meningkatkan kapasitas produksi dan moral.');
                } else {
                    emps.forEach(emp => {
                        const row = document.createElement('div');
                        row.className = 'data-row';
                        const identity = node('div');
                        identity.append(node('strong', '', emp.name), node('small', '', `${emp.roleLabel || emp.role} · Level ${emp.level}`));
                        row.append(identity, node('strong', '', `${formatMoney(emp.salary)} / hari`));
                        staffList.append(row);
                    });
                    card.append(staffList);
                }
                contentBox.append(card);

            } else if (currentTabId === 'fasilitas') {
                const card = document.createElement('section');
                card.className = 'card';
                card.innerHTML = `<h2 class="card-title">Kebijakan Kerja, Fasilitas & Moral</h2>`;
                flowText(card, 'Kebijakan jam kerja', c.workHours == null ? null : `${c.workHours} jam per hari`);
                flowText(card, 'Tingkat tunjangan fasilitas', c.benefitTier);
                flowText(card, 'Indeks kepuasan moral', c.morale == null ? null : `${c.morale}%`);

                const polBtn = document.createElement('button');
                polBtn.className = 'btn-primary';
                polBtn.style.marginTop = '12px';
                polBtn.textContent = 'Ubah kebijakan & fasilitas kerja';
                polBtn.onclick = () => openCompanyPolicyModal(c);
                card.append(polBtn);
                contentBox.append(card);

            } else if (currentTabId === 'keuangan') {
                const card = document.createElement('section');
                card.className = 'card company-finance-summary';
                card.innerHTML = `<h2 class="card-title">Keuangan, Modal & Laporan Usaha</h2>`;
                const balance = flowText(card, 'Saldo kas usaha', formatMoney(c.cash));
                balance.classList.add('company-finance-balance');
                balance.querySelector('strong').dataset.companySummary = 'cash';
                const arrears = flowText(card, 'Tunggakan gaji', c.payrollArrears == null ? null : formatMoney(c.payrollArrears));
                if (Number(c.payrollArrears) > 0) {
                    arrears.classList.add('portrait-warning');
                    arrears.firstElementChild.prepend(portraitImage('icon_tunggakan.svg'));
                }

                const funding = node('section', 'company-funding');
                funding.append(node('h2', 'card-title', 'Pendanaan usaha'));
                const actionGroup = document.createElement('div');
                actionGroup.className = 'shortcut-grid';

                const capBtn = document.createElement('button');
                capBtn.className = 'btn-primary';
                capBtn.textContent = 'Suntik modal / tarik dividen';
                capBtn.onclick = () => openCompanyCapitalModal(c);

                const loanBtn = document.createElement('button');
                loanBtn.className = 'btn-secondary';
                loanBtn.textContent = 'Ajukan pinjaman modal kerja';
                loanBtn.onclick = () => openDisburseLoanModal('LOAN-CORP-01', c.id);

                capBtn.prepend(portraitImage('icon_setor_modal.svg'));
                loanBtn.prepend(portraitImage('modal-kerja.svg'));
                actionGroup.append(capBtn, loanBtn);
                funding.append(actionGroup);
                card.append(funding);
                const insolvency = node('section', 'card');
                insolvency.append(node('h2', 'card-title', 'Status dan kewajiban usaha'));
                flowButton(insolvency, 'Tinjau pengajuan pailit', () => openCompanyInsolvency(c));
                card.append(insolvency);

                const history = node('details', 'card company-reports');
                const reportsPanel = node('div');
                history.append(node('summary', '', 'Laporan harian'), reportsPanel);
                history.addEventListener('toggle', function loadHistory() {
                    if (!history.open || flowPanel !== panel || !history.isConnected) return;
                    if (deferViewRead(loadHistory)) return;
                    reportsPanel.replaceChildren();
                    try {
                        const result = bridgeResult('getCompanyOperationsReports', c.id);
                        const reports = result.reports || [];
                        if (!reports.length) flowText(reportsPanel, 'Laporan harian', 'Belum ada laporan');
                        reports.slice().reverse().forEach(rep => {
                            const row = node('div', 'card');
                            flowText(row, 'Tanggal', new Date(rep.day * 86400000).toISOString().slice(0, 10));
                            flowText(row, 'Pendapatan', formatMoney(rep.revenue));
                            flowText(row, 'Gaji dibayar', formatMoney(rep.payrollPaid));
                            flowText(row, 'Biaya operasi', formatMoney(rep.operatingCost));
                            flowText(row, 'Tunggakan gaji', formatMoney(rep.payrollArrears));
                            flowText(row, 'Arus kas bersih', companyCashflowLabel(rep));
                            reportsPanel.append(row);
                        });
                    } catch (error) {
                        flowText(reportsPanel, 'Laporan belum dapat dimuat', error.message);
                        flowButton(reportsPanel, 'Coba lagi', loadHistory);
                    }
                });
                contentBox.append(card, history);
            }
        }

        renderCompanySubtabContent(activeSubtab);
    }

    function renderCollectionsGallery(container, isModal = false) {
        const wrap = document.createElement('div');
        wrap.className = 'collections-gallery-wrap';
        const categoryLabels = {
            VEHICLE: 'Kendaraan mewah', REAL_ESTATE: 'Properti & vila',
            JEWELRY: 'Perhiasan & berlian', ART_AND_WATCHES: 'Seni & jam tangan',
            MOTOR: 'Motor & kendaraan roda dua', MOBIL: 'Mobil kolektor',
            RUMAH: 'Hunian & properti', KOMERSIAL: 'Properti komersial & lahan',
            JAM: 'Jam tangan', PERMATA: 'Perhiasan & batu mulia', SENI: 'Karya seni',
            ANTIK: 'Barang antik', KAPAL: 'Yacht & kapal', PESAWAT: 'Jet & helikopter',
            TEKNO: 'Teknologi & aset digital', MEMO: 'Memorabilia'
        };
        let items;
        try {
            if (!bridge.getCollections) throw new Error('Layanan koleksi belum tersedia.');
            const response = JSON.parse(bridge.getCollections());
            if (response.success === false) throw new Error(response.message || 'Katalog gagal dimuat.');
            items = Array.isArray(response) ? response : response.collections || response.items || [];
        } catch (error) {
            flowText(wrap, 'Koleksi belum dapat dimuat', error.message);
            container.replaceChildren(wrap); return;
        }

        const controls = document.createElement('div');
        controls.className = 'collection-controls';

        const catRow = document.createElement('div');
        catRow.className = 'category-pills';
        catRow.style.cssText = 'display:flex; gap:6px; overflow-x:auto; padding-bottom:8px; margin-bottom:10px; scrollbar-width:none; flex-wrap:nowrap;';
        
        // Filter Rarity Sesuai Catatan Pemilik (Comment 1)
        const rarities = [
            { id: 'ALL', label: `Semua (${items.length})` },
            { id: 'UMUM', label: `⚪ Umum (${items.filter(i => (i.rarity || '').toUpperCase() === 'UMUM' || (i.rarity || '').toUpperCase() === 'STANDARD').length})` },
            { id: 'TIDAK_UMUM', label: `🟢 Tidak Umum (${items.filter(i => (i.rarity || '').toUpperCase() === 'TIDAK_UMUM').length})` },
            { id: 'LANGKA', label: `🔵 Langka (${items.filter(i => (i.rarity || '').toUpperCase() === 'LANGKA' || (i.rarity || '').toUpperCase() === 'RARE').length})` },
            { id: 'EPIK', label: `🟣 Epik (${items.filter(i => (i.rarity || '').toUpperCase() === 'EPIK').length})` },
            { id: 'LEGENDARIS', label: `🟡 Legendaris (${items.filter(i => (i.rarity || '').toUpperCase() === 'LEGENDARIS' || (i.rarity || '').toUpperCase() === 'LEGENDARY').length})` }
        ];

        if (!rarities.some(r => r.id === collectionFilterCategory)) collectionFilterCategory = 'ALL';
        rarities.forEach(r => {
            const btn = document.createElement('button');
            btn.className = 'subtab-pill' + (collectionFilterCategory === r.id ? ' active' : '');
            btn.style.cssText = 'flex-shrink:0 !important; white-space:nowrap !important; font-size:0.74rem; font-weight:700; padding:6px 12px;';
            btn.textContent = r.label;
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(collectionFilterCategory === r.id));
            btn.onclick = () => {
                collectionFilterCategory = r.id;
                renderCollectionsGallery(container, isModal);
            };
            catRow.appendChild(btn);
        });

        const statusRow = document.createElement('div');
        statusRow.className = 'filter-chips';
        statusRow.style.cssText = 'display:flex; gap:6px; margin-bottom:12px;';
        const statuses = [
            { id: 'ALL', label: 'Semua Status' },
            { id: 'OWNED', label: '✓ Dimiliki' },
            { id: 'UNOWNED', label: '○ Belum Dimiliki' }
        ];
        statuses.forEach(s => {
            const btn = document.createElement('button');
            btn.className = 'subtab-pill' + (collectionFilterOwnership === s.id ? ' active' : '');
            btn.style.cssText = 'flex:1; font-size:0.75rem; font-weight:700; padding:6px 0; text-align:center;';
            btn.textContent = s.label;
            btn.type = 'button';
            btn.onclick = () => {
                collectionFilterOwnership = s.id;
                renderCollectionsGallery(container, isModal);
            };
            statusRow.appendChild(btn);
        });

        controls.append(catRow, statusRow);
        wrap.appendChild(controls);

        const cardList = document.createElement('div');
        cardList.id = 'collections-card-list';
        wrap.appendChild(cardList);

        try {
            if (!items.length) {
                flowText(cardList, 'Koleksi', 'Katalog koleksi belum tersedia.');
                container.replaceChildren(wrap);
                return;
            }

            let filtered = items;
            if (collectionFilterCategory !== 'ALL') {
                filtered = filtered.filter(i => {
                    const r = (i.rarity || '').toUpperCase();
                    if (collectionFilterCategory === 'UMUM') return r === 'UMUM' || r === 'STANDARD';
                    if (collectionFilterCategory === 'LANGKA') return r === 'LANGKA' || r === 'RARE';
                    if (collectionFilterCategory === 'LEGENDARIS') return r === 'LEGENDARIS' || r === 'LEGENDARY';
                    return r === collectionFilterCategory;
                });
            }
            const rarityLabels = {
                'STANDARD': 'Umum',
                'UMUM': 'Umum',
                'TIDAK_UMUM': 'Tidak Umum',
                'RARE': 'Langka',
                'LANGKA': 'Langka',
                'EPIK': 'Epik',
                'LEGENDARY': 'Legendaris',
                'LEGENDARIS': 'Legendaris'
            };

            function transactCollectionItem(item, buy) {
                let currentRequestId = null;
                try {
                    let price = Number(item.currentValuation != null ? item.currentValuation : (item.basePrice || 0));
                    if (bridge.getCollections) {
                        try {
                            const freshRes = JSON.parse(bridge.getCollections());
                            const list = Array.isArray(freshRes) ? freshRes : (freshRes.collections || freshRes.items || []);
                            const fresh = list.find(x => x.id === item.id);
                            if (fresh) {
                                const freshPrice = Number(fresh.currentValuation != null ? fresh.currentValuation : (fresh.basePrice || 0));
                                if (freshPrice !== price) {
                                    clearCollectionIntent(item.id, buy);
                                    showGameToast('info', 'Valuasi Koleksi Berubah', `Harga saat ini telah diperbarui menjadi ${formatMoney(freshPrice)}. Silakan tinjau kembali.`);
                                    renderCollectionsGallery(container, isModal);
                                    return;
                                }
                                price = freshPrice;
                            }
                        } catch(ignored) {}
                    }
                    currentRequestId = getOrCreateCollectionRequestId(item.id, buy, price);
                    const req = { requestId: currentRequestId, itemId: item.id, buy, expectedPrice: price };
                    const res = JSON.parse(bridge.transactCollection(JSON.stringify(req)));
                    if (!res.success) {
                        if (res.status === 'STALE_VALUATION') {
                            clearCollectionIntent(item.id, buy);
                            showGameToast('info', 'Valuasi Koleksi Berubah', res.message || 'Harga telah diperbarui. Silakan tinjau kembali.');
                            renderCollectionsGallery(container, isModal);
                            return;
                        }
                        if (/kas.*tidak mencukupi|bukan milik|diagunkan/i.test(res.message || '')) {
                            clearCollectionIntent(item.id, buy);
                        }
                        throw new Error(res.message);
                    }
                    clearCollectionIntent(item.id, buy);
                    const transAmount = res.amount ? formatMoney(res.amount) : formatMoney(price);
                    showGameToast('success', buy ? 'Koleksi Berhasil Dibeli!' : 'Koleksi Berhasil Terjual!', buy ? `${item.name} berhasil dibeli seharga ${transAmount}. Masuk ke galeri aset mewah.` : `${item.name} berhasil dijual seharga ${transAmount}.`);
                    refreshSnapshot();
                    renderCollectionsGallery(container, isModal);
                    playUiAccent(container.querySelector(`[data-collection-id="${CSS.escape(String(item.id))}"]`));
                } catch(err) {
                    showGameToast('info', buy ? 'Pembelian Gagal' : 'Penjualan Gagal', err.message);
                }
            }

            function createCollectionCard(item, isOwned) {
                const card = document.createElement('article');
                card.className = 'card collection-item-card' + (isOwned ? ' owned-luxury' : '');
                card.setAttribute('data-collection-id', item.id);
                card.tabIndex = 0;
                card.setAttribute('role', 'article');

                const catIndo = categoryLabels[(item.category || '').toUpperCase()] || item.category || 'Aset Mewah';
                const rarityIndo = rarityLabels[(item.rarity || '').toUpperCase()] || item.rarityLabel || item.rarity || 'Standar';

                const isPledged = Boolean(item.isPledged || item.pledgedLoanId);
                const personalCash = latestSnapshot?.personalAccount?.cash?.IDR?.available
                    ? (parseInt(String(latestSnapshot.personalAccount.cash.IDR.available).replace(/[^0-9]/g, ''), 10) || 0)
                    : 0;
                const valuationPrice = Number(item.currentValuation != null ? item.currentValuation : (item.basePrice || 0));
                const canAfford = personalCash >= valuationPrice;

                card.setAttribute('aria-label', `Koleksi ${item.name}, kategori ${catIndo}, kelangkaan ${rarityIndo}, status ${isOwned ? 'dimiliki' : 'tersedia'}`);

                const headerDiv = document.createElement('div');
                headerDiv.className = 'section-heading';
                
                const leftMeta = document.createElement('div');
                leftMeta.className = 'flex-row';
                leftMeta.append(node('span', 'eyebrow', catIndo));
                if (isOwned) {
                    leftMeta.append(node('span', 'badge-owned', '✓ Dimiliki'));
                } else if (canAfford) {
                    leftMeta.append(node('span', 'badge-available', '○ Dapat Dibeli'));
                } else {
                    leftMeta.append(node('span', 'badge-locked', '🔒 Kas Kurang'));
                }
                if (isPledged) {
                    leftMeta.append(node('span', 'badge-pledged', 'Diagunkan'));
                }

                headerDiv.append(leftMeta);
                headerDiv.append(node('span', 'change-pill', rarityIndo));
                card.appendChild(headerDiv);

                const visualWrap = node('div', 'collection-visual-frame');
                visualWrap.style.background = 'radial-gradient(circle at center, #1e2d42 0%, #0d1522 100%)';
                visualWrap.style.borderRadius = '10px';
                visualWrap.style.overflow = 'hidden';
                visualWrap.style.display = 'flex';
                visualWrap.style.alignItems = 'center';
                visualWrap.style.justifyContent = 'center';
                visualWrap.style.minHeight = '140px';
                visualWrap.style.marginBottom = '8px';

                const img = document.createElement('img');
                img.src = `images/collections/${item.id}.webp`;
                img.alt = item.name;
                img.loading = 'lazy';
                img.style.maxWidth = '100%';
                img.style.maxHeight = '140px';
                img.style.objectFit = 'contain';
                img.onerror = () => {
                    img.onerror = () => { visualWrap.textContent = `${catIndo} · ${rarityIndo}`; };
                    img.src = `images/collections/${item.id}.png`;
                };
                visualWrap.appendChild(img);
                card.appendChild(visualWrap);

                const title = document.createElement('h3');
                title.className = 'card-title';
                title.style.cssText = 'font-size:0.82rem; font-weight:700; color:var(--text); line-height:1.3; margin:4px 0; overflow:hidden; text-overflow:ellipsis; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; min-height:2.2em;';
                title.textContent = item.name;
                card.appendChild(title);

                const priceRow = document.createElement('div');
                priceRow.style.cssText = 'font-size:0.88rem; font-weight:700; color:var(--gold); margin:2px 0;';
                priceRow.textContent = formatMoney(item.currentValuation);
                card.appendChild(priceRow);

                const metaRow = document.createElement('small');
                metaRow.style.cssText = 'font-size:0.66rem; color:var(--text-secondary); display:block; margin-bottom:8px; line-height:1.3;';
                metaRow.textContent = `+${item.reputationBonus || 0} Reputasi · Rawat: ${item.dailyMaintenanceCost ? formatMoney(item.dailyMaintenanceCost) + '/hr' : 'Rp 0'}`;
                card.appendChild(metaRow);

                const actionsRow = document.createElement('div');
                actionsRow.className = 'collection-actions-row';
                actionsRow.style.marginTop = 'auto';

                if (isOwned) {
                    if (isPledged) {
                        const actBtn = document.createElement('button');
                        actBtn.className = 'btn-secondary';
                        actBtn.disabled = true;
                        actBtn.style.cssText = 'width:100%; min-height:36px; padding:4px 8px; font-size:0.7rem;';
                        actBtn.textContent = 'Diagunkan';
                        actionsRow.appendChild(actBtn);
                    } else {
                        const actBtn = document.createElement('button');
                        actBtn.className = 'btn-secondary btn-collection-sell';
                        actBtn.type = 'button';
                        actBtn.style.cssText = 'width:100%; min-height:36px; padding:4px 8px; font-size:0.7rem; font-weight:700;';
                        actBtn.textContent = `Jual Koleksi`;
                        actBtn.onclick = (e) => {
                            e.stopPropagation();
                            transactCollectionItem(item, false);
                        };
                        actionsRow.appendChild(actBtn);
                    }
                } else {
                    const actBtn = document.createElement('button');
                    actBtn.className = 'btn-primary btn-collection-buy';
                    actBtn.type = 'button';
                    actBtn.style.cssText = 'width:100%; min-height:36px; padding:4px 8px; font-size:0.72rem; font-weight:700;';
                    if (canAfford) {
                        actBtn.textContent = `Beli`;
                        actBtn.onclick = (e) => {
                            e.stopPropagation();
                            transactCollectionItem(item, true);
                        };
                    } else {
                        actBtn.disabled = true;
                        actBtn.textContent = 'Kas Kurang';
                    }
                    actionsRow.appendChild(actBtn);
                }

                card.appendChild(actionsRow);

                card.onclick = (e) => {
                    if (e.target.closest('button')) return;
                    openCollectionItemDetailModal(item);
                };
                card.onkeydown = (e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && e.target === card) {
                        e.preventDefault();
                        openCollectionItemDetailModal(item);
                    }
                };
                return card;
            }

            const unownedItems = filtered.filter(i => !Boolean(i.isOwned || i.owned));
            const ownedItems = filtered.filter(i => Boolean(i.isOwned || i.owned));

            if (collectionFilterOwnership === 'ALL') {
                // Tampilan Semua Status: dua kelompok (Belum Dimiliki & Sudah Dimiliki)
                const secUnowned = document.createElement('div');
                secUnowned.className = 'collection-section-group';
                secUnowned.style.marginBottom = '20px';
                secUnowned.innerHTML = `<h2 class="card-title" style="margin:12px 0 8px; font-size:0.95rem; display:flex; justify-content:space-between; align-items:center;">
                    <span>Belum Dimiliki</span>
                    <span class="badge">${unownedItems.length}</span>
                </h2>`;
                if (!unownedItems.length) {
                    const empty = document.createElement('p');
                    empty.className = 'empty-state';
                    empty.textContent = 'Seluruh koleksi pada kategori ini telah Anda miliki.';
                    secUnowned.appendChild(empty);
                } else {
                    const grid = document.createElement('div');
                    grid.className = 'collection-grid-2col';
                    unownedItems.forEach(item => grid.appendChild(createCollectionCard(item, false)));
                    secUnowned.appendChild(grid);
                }
                cardList.appendChild(secUnowned);

                const secOwned = document.createElement('div');
                secOwned.className = 'collection-section-group';
                secOwned.style.marginBottom = '20px';
                secOwned.innerHTML = `<h2 class="card-title" style="margin:16px 0 8px; font-size:0.95rem; display:flex; justify-content:space-between; align-items:center;">
                    <span>Sudah Dimiliki</span>
                    <span class="badge-owned">${ownedItems.length}</span>
                </h2>`;
                if (!ownedItems.length) {
                    const empty = document.createElement('p');
                    empty.className = 'empty-state';
                    empty.textContent = 'Belum ada barang koleksi yang dimiliki pada kategori ini. Beli barang di atas untuk menambah portofolio kemewahan!';
                    secOwned.appendChild(empty);
                } else {
                    const grid = document.createElement('div');
                    grid.className = 'collection-grid-2col';
                    ownedItems.forEach(item => grid.appendChild(createCollectionCard(item, true)));
                    secOwned.appendChild(grid);
                }
                cardList.appendChild(secOwned);
            } else if (collectionFilterOwnership === 'OWNED') {
                const secOwned = document.createElement('div');
                secOwned.innerHTML = `<h2 class="card-title" style="margin:12px 0 8px; font-size:0.95rem; display:flex; justify-content:space-between; align-items:center;">
                    <span>Sudah Dimiliki</span>
                    <span class="badge-owned">${ownedItems.length}</span>
                </h2>`;
                if (!ownedItems.length) {
                    const empty = document.createElement('p');
                    empty.className = 'empty-state';
                    empty.textContent = 'Belum ada koleksi yang dimiliki pada kategori ini.';
                    secOwned.appendChild(empty);
                } else {
                    const grid = document.createElement('div');
                    grid.className = 'collection-grid-2col';
                    ownedItems.forEach(item => grid.appendChild(createCollectionCard(item, true)));
                    secOwned.appendChild(grid);
                }
                cardList.appendChild(secOwned);
            } else {
                // UNOWNED
                const secUnowned = document.createElement('div');
                secUnowned.innerHTML = `<h2 class="card-title" style="margin:12px 0 8px; font-size:0.95rem; display:flex; justify-content:space-between; align-items:center;">
                    <span>Belum Dimiliki</span>
                    <span class="badge">${unownedItems.length}</span>
                </h2>`;
                if (!unownedItems.length) {
                    const empty = document.createElement('p');
                    empty.className = 'empty-state';
                    empty.textContent = 'Seluruh koleksi pada kategori ini telah Anda miliki.';
                    secUnowned.appendChild(empty);
                } else {
                    const grid = document.createElement('div');
                    grid.className = 'collection-grid-2col';
                    unownedItems.forEach(item => grid.appendChild(createCollectionCard(item, false)));
                    secUnowned.appendChild(grid);
                }
                cardList.appendChild(secUnowned);
            }
        } catch(e) {
            flowText(cardList, 'Koleksi gagal dimuat', e.message);
        }
        container.replaceChildren(wrap);
    }

    function renderFirmaDanaSection(container) {
        if (!bridge.getFirmSnapshot) {
            flowText(container, 'Kelola Dana', 'Data dana kelolaan belum tersedia.');
            return;
        }
        try {
            const firm = JSON.parse(bridge.getFirmSnapshot());
            if (!firm.success) throw new Error(firm.message || 'Data firma belum tersedia.');
            if (firm.success) {
                const summary = node('section', 'firm-summary card');
                summary.append(node('h2', 'card-title', 'Firma investasi'));
                summary.append(node('p', 'muted', 'Kelola dana klien dan peroleh fee. Dana klien terpisah dari uang pribadi Anda.'));
                metricCard(summary, 'Dana klien (AUM)', firm.aumIdr, `${firm.activeClientCount} klien aktif`);
                flowText(summary, 'Kapasitas', firm.aumCapacityIdr);
                if (firm.aumCapacityUtilizationPct != null) {
                    const progress = node('progress'); progress.max = 100;
                    progress.value = Math.max(0, Math.min(100, Number(firm.aumCapacityUtilizationPct)));
                    progress.setAttribute('aria-label', `Kapasitas AUM terpakai ${Number(firm.aumCapacityUtilizationPct).toFixed(1)}%`);
                    summary.append(progress);
                }
                container.append(summary);

                // 3. Section Mandat Klien
                const mandatesSection = document.createElement('section');
                mandatesSection.className = 'card firm-mandates-section';
                mandatesSection.append(node('h2', 'card-title', 'Klien & mandat'));

                const isMandateUnlocked = latestSnapshot?.featureAccess?.mandates?.unlocked === true;
                if (!isMandateUnlocked) {
                    const lockNotice = node('div', 'notice');
                    lockNotice.append(
                        node('strong', '', 'Pengelolaan Mandat Klien Terkunci'),
                        node('p', '', 'Pangkat saat ini belum memenuhi syarat untuk mengelola dana pihak ketiga. Capai jabatan Portfolio Manager untuk membuka hak kelola mandat.')
                    );
                    const reqBtn = node('button', 'btn-secondary', 'Lihat syarat promosi karier');
                    reqBtn.type = 'button';
                    reqBtn.style.marginTop = '8px';
                    reqBtn.onclick = () => openPlayerProfileModal();
                    lockNotice.append(reqBtn);
                    mandatesSection.append(lockNotice);
                }

                const mandates = firm.mandates || [];
                if (!mandates.length) {
                    const empty = document.createElement('p');
                    empty.className = 'empty-state';
                    empty.textContent = 'Belum ada tawaran mandat klien. Tawaran baru akan masuk seiring peningkatan reputasi dan kenaikan pangkat karier.';
                    mandatesSection.append(empty);
                } else {
                    [...mandates].sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE')).forEach(mandate => {
                        const mCard = document.createElement('article');
                        mCard.className = 'card mandate-card';
                        mCard.setAttribute('data-mandate-id', mandate.id);

                        const top = node('div', 'section-heading');
                        top.append(node('span', 'eyebrow', mandate.riskProfile), node('span', 'badge-status', mandate.statusLabel || mandate.status));
                        mCard.append(top, node('h3', '', mandate.clientName));
                        flowText(mCard, 'Setoran modal awal', mandate.initialDeposit);

                        const btnReview = node('button', mandate.status === 'OFFERED' ? 'btn-primary' : 'btn-secondary', 'Tinjau rincian mandat');
                        btnReview.type = 'button';
                        btnReview.style.marginTop = '10px';
                        btnReview.onclick = () => openMandateDetailModal(mandate);
                        mCard.append(btnReview);
                        mandatesSection.append(mCard);
                    });
                }
                container.append(mandatesSection);
                const performance = node('section', 'card');
                performance.append(node('h2', 'card-title', 'Kinerja & fee'));
                flowButton(performance, 'Laporan klien & fee', openClientReports);
                flowButton(performance, 'Alokasi portofolio', openFundBuilder, 'fundBuilder');
                flowButton(performance, 'Rekrut analis', openHeadhuntingModal);
                container.append(performance);
            }
        } catch (error) { flowText(container, 'Firma gagal dimuat', error.message); }
    }

    function openMandateDetailModal(mandate) {
        if (deferViewRead(openMandateDetailModal, ...arguments)) return;
        const panel = showFlow('Detail Mandat: ' + mandate.clientName);
        panel.setAttribute('data-mandate-detail-id', mandate.id);

        const card = node('section', 'card');
        const meta = node('div', 'section-heading');
        meta.append(node('span', 'eyebrow', `Klien ${mandate.riskProfile}`), node('span', 'badge-status', mandate.statusLabel || mandate.status));
        card.append(meta, node('h2', 'card-title', mandate.clientName));

        flowText(card, 'ID Mandat', mandate.id);
        flowText(card, 'Status mandat', mandate.statusLabel || mandate.status);
        flowText(card, 'Akun klien terpisah', mandate.accountId || 'Belum ada akun klien');
        flowText(card, 'Profil risiko & benchmark', `${mandate.riskProfile} (Benchmark: ${mandate.benchmark})`);
        flowText(card, 'Setoran modal awal', mandate.initialDeposit);
        flowText(card, 'Batas konsentrasi per saham', mandate.maxConcentration != null ? `${(Number(mandate.maxConcentration) * 100).toFixed(0)}% maksimal per emiten` : '-');
        flowText(card, 'Cadangan kas minimum', mandate.minCashReserve != null ? `${(Number(mandate.minCashReserve) * 100).toFixed(0)}% kas likuid` : '-');
        flowText(card, 'Tarif management fee tahunan', mandate.managementFeeAnnualRate != null ? `${(Number(mandate.managementFeeAnnualRate) * 100).toFixed(1)}% p.a.` : '-');
        flowText(card, 'Tarif performance fee', mandate.performanceFeeRate != null ? `${(Number(mandate.performanceFeeRate) * 100).toFixed(0)}% di atas HWM` : '-');
        flowText(card, 'High-Water Mark (HWM)', mandate.highWaterMark || '-');
        flowText(card, 'Skor kepercayaan klien (Trust)', `${mandate.trust} / 100`);
        panel.append(card);

        const actions = node('section', 'card');
        actions.append(node('h3', 'card-title', 'Tindakan Mandat'));

        const isMandateUnlocked = latestSnapshot?.featureAccess?.mandates?.unlocked === true;

        if (mandate.status === 'OFFERED') {
            if (isMandateUnlocked && bridge.acceptClientMandate) {
                flowButton(actions, 'Terima Mandat Kelolaan Klien', () => {
                    try {
                        const res = JSON.parse(bridge.acceptClientMandate(mandate.id));
                        if (!res.success) throw new Error(res.message);
                        showGameToast('success', 'Mandat Diterima!', `${res.message}. Akun kelolaan: ${res.accountId}`);
                        refreshSnapshot();
                        closeFlow();
                        loadFirmaView('dana');
                        playUiAccent(views.firma.querySelector(`[data-mandate-id="${CSS.escape(String(mandate.id))}"]`));
                    } catch (err) {
                        showGameToast('info', 'Penerimaan Mandat Ditolak', err.message);
                    }
                });
            } else {
                const lockP = node('p', 'notice', 'Firma terbuka otomatis saat kamu menjadi Portfolio Manager.');
                const viewReqBtn = node('button', 'btn-secondary', 'Lihat syarat promosi karier');
                viewReqBtn.type = 'button';
                viewReqBtn.style.marginTop = '8px';
                viewReqBtn.onclick = () => openPlayerProfileModal();
                actions.append(lockP, viewReqBtn);
            }
        } else if (mandate.status === 'ACTIVE') {
            actions.append(node('p', 'notice', `Mandat aktif dikelola. Akun kelolaan: ${mandate.accountId}. Saldo dan posisi saham terpisah 100% dari rekening pribadi manajer. Transaksi dilakukan melalui menu Pasar dengan memilih akun klien.`));
            const viewReportsBtn = node('button', 'btn-secondary', 'Lihat laporan performa & fee klien');
            viewReportsBtn.type = 'button';
            viewReportsBtn.style.marginTop = '8px';
            viewReportsBtn.onclick = () => openClientReports();
            actions.append(viewReportsBtn);
        }
        panel.append(actions);
    }

    function openFoundCompanyModal() {
        if (deferViewRead(openFoundCompanyModal, ...arguments)) return;
        const panel = showFlow('Dirikan Perusahaan Baru');
        flowText(panel, 'Syarat & ketentuan', 'Pendirian anak usaha memerlukan modal minimal Rp 25.000.000 dari kas pribadi.');

        const nameLabel = document.createElement('label');
        nameLabel.textContent = 'Nama perusahaan'; nameLabel.htmlFor = 'company-name';
        const nameInput = document.createElement('input'); nameInput.id = 'company-name';
        nameInput.className = 'input-field';
        nameInput.placeholder = 'Contoh: Nusantara Tech Solusindo';

        const secLabel = document.createElement('label');
        secLabel.textContent = 'Sektor bisnis'; secLabel.htmlFor = 'company-sector';
        const secSelect = document.createElement('select'); secSelect.id = 'company-sector';
        secSelect.className = 'input-field';
        secSelect.innerHTML = `
            <option value="JASA">Jasa & Keuangan (FINANCIAL)</option>
            <option value="ENERGY">Energi & Sumber Daya (ENERGY)</option>
            <option value="RITEL">Ritel & Konsumer (CONSUMER)</option>
            <option value="TECHNOLOGY">Teknologi & Digital (TECHNOLOGY)</option>
            <option value="MANUFAKTUR">Manufaktur & Produksi</option>
        `;

        const capLabel = document.createElement('label');
        capLabel.textContent = 'Modal disetor (minimal Rp 25.000.000)'; capLabel.htmlFor = 'company-capital';
        const capInput = document.createElement('input'); capInput.id = 'company-capital';
        capInput.type = 'number';
        capInput.className = 'input-field';
        capInput.value = '25000000';
        capInput.min = '25000000';
        capInput.step = '5000000';

        const submitBtn = document.createElement('button');
        submitBtn.className = 'btn-primary';
        submitBtn.style.marginTop = '12px';
        submitBtn.textContent = 'Resmikan Pendirian Perusahaan';

        const statusMsg = document.createElement('p');
        statusMsg.setAttribute('role', 'status');
        statusMsg.style.margin = '8px 0';

        const companyId = generateSafeId('COMP');
        const forecast = node('section', 'card');
        function renderFoundingForecast() {
            forecast.replaceChildren(node('h2', 'card-title', 'Perkiraan sebelum pendirian'));
            submitBtn.disabled = true;
            try {
                const quote = bridgeResult('previewFoundCompany', JSON.stringify({
                    id: companyId, sector: secSelect.value, capital: capInput.value
                }));
                flowText(forecast, 'Modal dari kas pribadi', formatMoney(quote.capital));
                flowText(forecast, 'Gaji CEO per hari game', formatMoney(quote.payroll));
                flowText(forecast, 'Biaya operasi per hari game', formatMoney(quote.operations));
                flowText(forecast, 'Total biaya per 30 menit nyata', formatMoney(quote.dailyFixedCost));
                flowText(forecast, 'Omzet contoh hari pertama', formatMoney(quote.firstRevenue));
                flowText(forecast, 'Laba/rugi contoh hari pertama', formatMoney(quote.firstNet));
                flowText(forecast, 'Kas mulai kurang untuk biaya penuh', quote.firstShortfallDay == null
                    ? 'Tidak terproyeksi dalam 30 hari game' : `Hari game ke-${quote.firstShortfallDay}`);
                forecast.append(node('p', 'notice', 'Perkiraan memakai kondisi pasar saat ini. Omzet dan waktu kas habis bisa berubah.'));
                if (!quote.affordable) flowText(forecast, 'Kas pribadi', 'Belum cukup untuk menyetor modal ini.');
                submitBtn.disabled = !quote.affordable;
            } catch (error) {
                flowText(forecast, 'Perkiraan belum tersedia', error.message);
            }
        }
        submitBtn.onclick = () => {
            renderFoundingForecast();
            if (submitBtn.disabled) return;
            try {
                const name = nameInput.value.trim();
                if (!name) throw new Error('Nama perusahaan wajib diisi');
                const capital = Number(capInput.value);
                if (capital < 25000000) throw new Error('Modal minimal Rp 25.000.000');

                const req = {
                    id: companyId,
                    name: name,
                    sector: secSelect.value,
                    capital: capInput.value
                };
                const res = JSON.parse(bridge.foundCompany(JSON.stringify(req)));
                if (!res.success) throw new Error(res.message);
                submitBtn.disabled = true;
                statusMsg.textContent = 'Perusahaan berhasil didirikan!';
                statusMsg.style.color = 'var(--positive)';
                playUiAccent(statusMsg, '--warning', 530);
                showGameToast('success', 'Perusahaan Berhasil Didirikan!', `${name} resmi beroperasi.`);
                refreshSnapshot();
                setTimeout(() => {
                    if (!panel.isConnected) return;
                    closeFlow();
                    loadFirmaView('usaha');
                }, 600);
            } catch (err) {
                statusMsg.textContent = 'Gagal: ' + err.message;
                statusMsg.style.color = 'var(--negative)';
            }
        };

        const sectorPreview = node('div');
        const showSector = () => sectorPreview.replaceChildren(companyArt(secSelect.value));
        secSelect.addEventListener('change', () => { showSector(); renderFoundingForecast(); });
        capInput.addEventListener('input', renderFoundingForecast);
        showSector();
        renderFoundingForecast();
        panel.append(nameLabel, nameInput, secLabel, secSelect, sectorPreview, capLabel, capInput, forecast, submitBtn, statusMsg);
    }

    function openCompanyStaffModal(company) {
        if (deferViewRead(openCompanyStaffModal, ...arguments)) return;
        const panel = showFlow(`Pegawai · ${company.name}`);
        try {
            const staff = JSON.parse(bridge.getCompanyStaff(company.id));
            if (!staff.success) throw new Error(staff.message);
            flowText(panel, 'Payroll harian', formatMoney(staff.dailyPayroll));
            flowText(panel, 'Tunggakan gaji', formatMoney(staff.payrollArrears));
            flowText(panel, 'Waktu berlaku', 'Perubahan dihitung pada penyelesaian operasi harian berikutnya.');
            for (const employee of staff.employees) {
                const card = node('section', 'card');
                flowText(card, employee.name, `${employee.department} · ${employee.roleLabel} · Level ${employee.level}`);
                flowText(card, 'Gaji harian', formatMoney(employee.salary));
                const train = flowButton(card, 'Latih pegawai', () => openCompanyStaffReview(company, 'TRAIN', employee.id));
                train.disabled = employee.level >= 5;
                if (train.disabled) train.textContent = 'Level maksimum';
                if (employee.role !== 'CEO') {
                    for (const vacancy of staff.candidates.filter(candidate => candidate.available))
                        flowButton(card, `Tempatkan: ${vacancy.roleLabel}`, () => openCompanyStaffReview(company, 'ASSIGN', employee.id, vacancy.role));
                    flowButton(card, 'Berhentikan pegawai', () => openCompanyStaffReview(company, 'DISMISS', employee.id));
                }
                panel.append(card);
            }
            for (const candidate of staff.candidates.filter(candidate => candidate.available)) {
                const card = node('section', 'card');
                flowText(card, candidate.name, `${candidate.department} · ${candidate.roleLabel}`);
                flowText(card, 'Gaji harian', formatMoney(candidate.salary));
                flowButton(card, 'Tinjau perekrutan', () => openCompanyStaffReview(company, 'HIRE', candidate.id, candidate.role));
                panel.append(card);
            }
        } catch (error) { flowText(panel, 'Pegawai belum dapat dimuat', error.message); }
    }

    function openCompanyStaffReview(company, action, employeeId, role) {
        const panel = showFlow('Tinjau perubahan pegawai', true);
        playUiEntrance(panel);
        const request = {companyId:company.id, action, employeeId, role, requestId:generateSafeId('STAFF')};
        try {
            const quote = JSON.parse(bridge.previewCompanyStaffAction(JSON.stringify(request)));
            if (!quote.success) throw new Error(quote.message);
            request.expectedVersion = quote.staffVersion;
            flowText(panel, 'Perusahaan', company.name);
            flowText(panel, 'Biaya satu kali', formatMoney(quote.cost));
            flowText(panel, 'Payroll harian', `${formatMoney(quote.dailyPayrollBefore)} → ${formatMoney(quote.dailyPayrollAfter)}`);
            flowText(panel, 'Gaji pegawai', `${formatMoney(quote.salaryBefore)} → ${formatMoney(quote.salaryAfter)}`);
            flowText(panel, 'Mulai berlaku', 'Operasi harian berikutnya; tunggakan lama tetap wajib dibayar.');
            const status = node('p'); status.setAttribute('role','status'); panel.append(status);
            const submit = flowButton(panel, 'Konfirmasi perubahan pegawai', () => {
                try {
                    const receipt = JSON.parse(bridge.manageCompanyStaff(JSON.stringify(request)));
                    if (!receipt.success) throw new Error(receipt.message);
                    submit.disabled = true;
                    status.textContent = `Perubahan tersimpan. Bukti: ${receipt.receiptId}`;
                    playUiAccent(status);
                    refreshSnapshot();
                    flowButton(panel, 'Kembali ke pegawai', () => openCompanyStaffModal(company));
                } catch (error) { status.textContent = error.message; }
            });
        } catch (error) { flowText(panel, 'Perubahan ditolak', error.message); }
    }

    function openCompanyPolicyModal(company) {
        if (deferViewRead(openCompanyPolicyModal, ...arguments)) return;
        const panel = showFlow(`Kebijakan kerja · ${company.name}`);
        flowText(panel, 'Kebijakan Kerja', 'Atur jam kerja dan tingkat fasilitas staf untuk efisiensi.');

        const hourLabel = document.createElement('label');
        hourLabel.textContent = 'Jam kerja per hari';
        const hourSelect = document.createElement('select');
        hourSelect.id = 'company-work-hours'; hourLabel.htmlFor = hourSelect.id;
        hourSelect.className = 'input-field';
        hourSelect.innerHTML = `
            <option value="6" ${company.workHours === 6 ? 'selected' : ''}>6 Jam (Fleksibel & Sejahtera)</option>
            <option value="8" ${company.workHours === 8 || !company.workHours ? 'selected' : ''}>8 Jam (Standar Produktif)</option>
            <option value="10" ${company.workHours === 10 ? 'selected' : ''}>10 Jam (Intensif & Cepat)</option>
        `;

        const benLabel = document.createElement('label');
        benLabel.textContent = 'Tingkat fasilitas karyawan';
        const benSelect = document.createElement('select');
        benSelect.id = 'company-benefits'; benLabel.htmlFor = benSelect.id;
        benSelect.className = 'input-field';
        benSelect.innerHTML = `
            <option value="STANDARD" ${company.benefitTier === 'STANDARD' ? 'selected' : ''}>Standard (BPJS & Asuransi Dasar)</option>
            <option value="PREMIUM" ${company.benefitTier === 'PREMIUM' ? 'selected' : ''}>Premium (Makan Siang & Medical Swasta)</option>
            <option value="LUXURY" ${company.benefitTier === 'LUXURY' ? 'selected' : ''}>Luxury (Bonus Saham & Wellness Full)</option>
        `;

        const saveBtn = document.createElement('button');
        saveBtn.className = 'btn-primary';
        saveBtn.style.marginTop = '12px';
        saveBtn.textContent = 'Terapkan Kebijakan';

        const statusMsg = document.createElement('p');
        statusMsg.style.margin = '8px 0';

        saveBtn.onclick = () => {
            try {
                const req = {
                    companyId: company.id,
                    workHours: Number(hourSelect.value),
                    benefitTier: benSelect.value
                };
                reviewCompanyAction(Object.assign(req, {action:'POLICY'}));
            } catch (err) {
                statusMsg.textContent = 'Gagal: ' + err.message;
                statusMsg.style.color = 'var(--negative)';
            }
        };

        panel.append(hourLabel, hourSelect, benLabel, benSelect, saveBtn, statusMsg);
    }

    function openCompanyCapitalModal(company) {
        if (deferViewRead(openCompanyCapitalModal, ...arguments)) return;
        const panel = showFlow(`Transfer modal · ${company.name}`);
        flowText(panel, 'Arus kas modal', 'Pindahkan dana antara kas pribadi dan anak usaha. Total kekayaan pribadi tetap konsisten.');

        const dirLabel = document.createElement('label');
        dirLabel.textContent = 'Arah transfer dana';
        const dirSelect = document.createElement('select');
        dirSelect.id = 'company-transfer-direction'; dirLabel.htmlFor = dirSelect.id;
        dirSelect.className = 'input-field';
        dirSelect.innerHTML = `
            <option value="TO_COMPANY">Suntik Modal (Pribadi -> Anak Usaha)</option>
            <option value="TO_PERSONAL">Tarik Dividen (Anak Usaha -> Pribadi)</option>
        `;

        const amtLabel = document.createElement('label');
        amtLabel.textContent = 'Jumlah dana (IDR)';
        const amtInput = document.createElement('input');
        amtInput.id = 'company-transfer-amount'; amtLabel.htmlFor = amtInput.id;
        amtInput.type = 'number';
        amtInput.className = 'input-field';
        amtInput.value = '10000000';
        amtInput.step = '1000000';

        const submitBtn = document.createElement('button');
        submitBtn.className = 'btn-primary';
        submitBtn.style.marginTop = '12px';
        submitBtn.textContent = 'Eksekusi Transfer Modal';

        const statusMsg = document.createElement('p');
        statusMsg.style.margin = '8px 0';

        submitBtn.onclick = function reviewCapitalTransfer() {
            if (deferViewRead(reviewCapitalTransfer)) return;
            try {
                const amt = Number(amtInput.value);
                if (amt <= 0) throw new Error('Jumlah transfer harus lebih dari 0');
                const req = {
                    companyId: company.id,
                    amount: String(amt),
                    toCompany: dirSelect.value === 'TO_COMPANY'
                };
                const quote = JSON.parse(bridge.companyCapitalAction(JSON.stringify(req)));
                commandReview('Review transfer modal', quote, [
                    ['Jumlah', formatMoney(req.amount)], ['Arah', req.toCompany ? 'Pribadi → Perusahaan' : 'Perusahaan → Pribadi'],
                    ['Cadangan operasi', formatMoney(quote.reserve || quote.reserveRaw || 0)]
                ], (requestId) => bridge.companyCapitalAction(JSON.stringify(Object.assign({}, req, {requestId,expectedVersion:quote.version}))), loadFirmaView);
            } catch (err) {
                statusMsg.textContent = 'Transfer gagal: ' + err.message;
                statusMsg.style.color = 'var(--negative)';
            }
        };

        panel.append(dirLabel, dirSelect, amtLabel, amtInput, submitBtn, statusMsg);
    }

    function commandReview(title, quote, rows, execute, after, milestone = false) {
        if (!quote || quote.success === false || quote.eligible === false) throw new Error((quote && quote.message) || 'Syarat transaksi belum terpenuhi');
        const panel = showFlow(title);
        playUiEntrance(panel);
        rows.forEach(([label,value]) => flowText(panel,label,String(value)));
        const requestId = 'CMD-' + Date.now() + '-' + Math.random().toString(36).slice(2,10);
        const status = node('p'); status.setAttribute('role','status'); panel.append(status);
        const button = flowButton(panel, 'Konfirmasi', async () => {
            button.disabled = true; status.textContent = 'Memproses…';
            try {
                if (clockSyncRunning) await clockSyncPromise;
                const result = JSON.parse(execute(requestId));
                if (!result || result.success === false) throw new Error((result && result.message) || 'Hasil belum terkonfirmasi');
                status.textContent = 'Tindakan selesai dan tersimpan.';
                if (milestone) playUiAccent(panel.querySelector('.data-row'), '--warning', 530);
                else playUiAccent(status);
                refreshSnapshot();
                flowButton(panel, 'Selesai', () => { closeFlow(); if (after) after(); });
            } catch (error) { button.disabled = false; status.textContent = error.message + ' Ulangi dengan permintaan yang sama.'; }
        });
    }

    function reviewCompanyAction(request) {
        if (deferViewRead(reviewCompanyAction, request)) return;
        try {
        const quote = bridgeResult('previewCompanyAction',JSON.stringify(request));
        commandReview(request.action === 'UPGRADE' ? 'Review peningkatan perusahaan' : 'Review kebijakan kerja', quote, [
            ['Level', `${quote.levelBefore} → ${quote.levelAfter}`], ['Biaya', formatMoney(quote.cost)],
            ['Gaji harian', `${formatMoney(quote.dailyPayrollBefore)} → ${formatMoney(quote.dailyPayrollAfter)}`],
            ['Biaya operasi', `${formatMoney(quote.dailyOperatingCostBefore)} → ${formatMoney(quote.dailyOperatingCostAfter)}`],
            ['Berlaku', 'Pada perhitungan operasional berikutnya']
        ], requestId => bridge.executeCompanyAction(JSON.stringify(Object.assign({}, request,{requestId,expectedVersion:quote.version}))), loadFirmaView, request.action === 'UPGRADE');
        } catch(error) { const panel=showFlow('Transaksi Usaha Belum Diproses');flowText(panel,'Alasan',error.message); }
    }

    function openMultiAssetOrder(product, buy) {
        const panel = showFlow(`${buy ? 'Beli' : 'Jual'} ${product.ticker}`);
        const label = node('label','','Jumlah unit'); const input = node('input','input-field');
        input.type='number'; input.min='1'; input.step='1'; input.value='1'; input.id='multiasset-quantity'; label.htmlFor=input.id;
        panel.append(label,input); const status=node('p'); status.setAttribute('role','status'); panel.append(status);
        flowButton(panel,'Tinjau transaksi',function reviewMultiAsset() {
            if (deferViewRead(reviewMultiAsset)) return;
            try {
                const request={instrumentId:product.id,buy,quantity:Number(input.value)};
                const quote=JSON.parse(bridge.multiAssetOrder(JSON.stringify(request)));
                commandReview('Review transaksi multi-aset',quote,[['Produk',product.name],['Jumlah',request.quantity],['Harga / unit',formatMoney(quote.unitPrice)],['Biaya',formatMoney(quote.fee)],['Perubahan kas',formatMoney(quote.cashChange)]],
                    requestId=>bridge.multiAssetOrder(JSON.stringify(Object.assign({},request,{requestId,quoteVersion:quote.quoteVersion}))),loadAsetView);
            } catch(error) { status.textContent=error.message; }
        });
    }

    function bridgeResult(method, ...args) {
        if (typeof bridge[method] !== 'function') throw new Error('Fitur belum dapat dihubungkan. Buka kembali aplikasi.');
        const result = JSON.parse(bridge[method](...args));
        if (!result || result.success === false) throw new Error((result && result.message) || 'Permintaan belum terkonfirmasi');
        return result;
    }

    function instrumentSelect(panel, label, id, multiple = false) {
        const caption = node('label', '', label); caption.htmlFor = id;
        const select = node('select', 'input-field'); select.id = id; select.multiple = multiple;
        const stocks = JSON.parse(bridge.getInstruments('', '', null, true));
        stocks.forEach(stock => {
            const option = node('option', '', `${stock.ticker} · ${stock.exchange} · ${stock.name}`);
            option.value = stock.id; select.append(option);
        });
        if (multiple) { select.size = 5; flowText(panel, 'Pilihan', 'Pilih 2–4 instrumen. Sentuh untuk memilih atau gunakan tombol Ctrl/Command pada keyboard desktop.'); }
        panel.append(caption, select); return select;
    }

    function openResearchTerminal() {
        closeFlow();
        openFinanceRoute('radar');
    }

    function renderResearchTools(panel) {
        const label = node('label', '', 'Layanan Intelijen'); label.htmlFor = 'terminal-kind';
        const kind = node('select', 'input-field'); kind.id = 'terminal-kind';
        [['inbox','Kotak masuk analis'],['consensus','Konsensus analis · Pro'],['comparison','Bandingkan instrumen · Pro'],['alternative','Data alternatif · Whale'],['npc_trades','Radar transaksi besar NPC · Pro']].forEach(([value,title]) => {
            const option = node('option','',title); option.value=value; kind.append(option);
        });
        panel.append(label,kind);
        const selection = node('section'); panel.append(selection);
        let selected;
        const changeKind = () => {
            selection.replaceChildren(); selected = null;
            if (kind.value !== 'inbox' && kind.value !== 'npc_trades') selected = instrumentSelect(selection, kind.value === 'comparison' ? 'Instrumen pembanding' : 'Instrumen', 'terminal-instruments', kind.value === 'comparison');
        };
        kind.onchange=changeKind; changeKind();
        const status=node('p'); status.setAttribute('role','status');
        const results=node('section');
        flowButton(panel,'Tampilkan data intelijen',()=>{
            status.textContent='Memuat…'; results.replaceChildren();
            try {
                if (kind.value === 'npc_trades') {
                    if (!bridge.getLargeNpcTransactions) throw new Error('Fitur transaksi besar NPC belum tersedia.');
                    const res = JSON.parse(bridge.getLargeNpcTransactions());
                    if (!res.success) throw new Error(res.message);
                    status.textContent = '';
                    const listCard = node('section', 'card');
                    listCard.append(node('h3', 'card-title', 'Radar Transaksi Besar Konglomerat NPC (≥ Rp 500 Juta)'));
                    const txs = res.transactions || [];
                    if (!txs.length) {
                        emptyState(listCard, 'Belum Ada Transaksi Besar', 'Belum ada transaksi konglomerat di atas Rp 500 juta pada periode saat ini.');
                    } else {
                        txs.forEach(t => {
                            const r = node('div', 'data-row');
                            r.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--border);';
                            r.innerHTML = `<div><strong>${t.accountName || 'Konglomerat NPC'}</strong><br><small style="color:var(--text-muted);">${t.description}</small></div><strong style="color:var(--accent);">${t.amount}</strong>`;
                            listCard.append(r);
                        });
                    }
                    results.append(listCard);
                    return;
                }
                const request={kind:kind.value};
                if (selected && kind.value === 'comparison') request.instrumentIds=Array.from(selected.selectedOptions, option=>option.value);
                else if (selected) request.instrumentId=selected.value;
                const data=bridgeResult('researchQuery',JSON.stringify(request));
                status.textContent='';
                flowText(results,'Waktu data',new Date(data.asOf).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}));
                if (data.source) flowText(results,'Sumber',data.source);
                if (kind.value === 'inbox') {
                    if (!(data.messages || []).length) emptyState(results,'Belum ada pesan','Laporan analis yang sudah terbit akan muncul di sini.');
                    (data.messages || []).forEach(message=>{
                        const card=node('article','card'); results.append(card);
                        card.append(node('h2','',`${message.ticker} · ${message.analyst}`));
                        flowText(card,'Perusahaan riset',message.firm); flowText(card,'Opini',message.recommendation);
                        flowText(card,'Target',`${message.currency} ${message.targetPrice}`);
                        flowText(card,'Terbit',new Date(message.publishedAt).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}));
                        card.append(node('p','article-copy',message.thesis));
                    });
                } else if (kind.value === 'comparison') {
                    (data.instruments || []).forEach(item=>{
                        const card=node('article','card'); results.append(card); card.append(node('h2','',item.name));
                        flowText(card,'Instrumen',item.instrumentId); flowText(card,'Sektor',item.sector);
                        flowText(card,'Harga',`${item.currency} ${item.price}`); flowText(card,'Perubahan sesi',`${Number(item.dailyChangePercent).toFixed(2)}%`);
                        flowText(card,'Volume sesi',item.sessionVolume); flowText(card,'Jumlah opini',item.consensus.sampleCount);
                        flowText(card,'Target rata-rata',item.consensus.meanTarget == null ? 'Belum tersedia' : `${item.currency} ${item.consensus.meanTarget}`);
                    });
                } else if (kind.value === 'consensus') {
                    flowText(results,'Jumlah opini',data.sampleCount);
                    [['meanTarget','Target rata-rata'],['medianTarget','Target median'],['minTarget','Target terendah'],['maxTarget','Target tertinggi']].forEach(([key,title])=>flowText(results,title,data[key] == null ? 'Belum tersedia' : `${data.currency} ${data[key]}`));
                    flowText(results,'Sebaran opini',`Beli ${data.buy} · Tahan ${data.hold} · Jual ${data.sell}`);
                    (data.reports || []).forEach(report=>flowText(results,`${report.analyst} · ${report.firm}`,`${report.recommendation} · ${report.currency} ${report.targetPrice}`));
                } else {
                    flowText(results,'Jendela berita',`${data.observationWindowDays} hari game`); flowText(results,'Jumlah sumber',data.sampleCount);
                    flowText(results,'Sentimen berita',data.newsSentiment); flowText(results,'Volume sesi',data.observedSessionVolume);
                    flowText(results,'Perubahan harga',`${Number(data.priceChangePercent).toFixed(2)}%`);
                    (data.sources || []).forEach(source=>flowText(results,new Date(source.publishedAt).toLocaleDateString('id-ID',{timeZone:'Asia/Jakarta'}),source.headline));
                }
                if (data.uncertainty) results.append(node('p','notice',data.uncertainty));
            } catch(error) { status.textContent=error.message; }
        });
        panel.append(status,results);
    }

    function openPerformanceReport() {
        const panel=showFlow('Hasil investasi & arus kas');
        try {
            const data=bridgeResult('getPerformanceReport');
            [['weekly','Minggu berjalan'],['run','Perjalanan saat ini']].forEach(([key,title])=>{
                const period=data[key]; if (!period) return;
                const card=node('section','card'); panel.append(card); card.append(node('h2','',title));
                flowText(card,'Awal periode',new Date(period.startTimestamp).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}));
                flowText(card,'Kekayaan awal',formatMoney(period.openingRaw)); flowText(card,'Kekayaan akhir',formatMoney(period.closingRaw));
                flowText(card,'Arus noninvestasi',formatMoney(period.nonInvestmentFlowsRaw)); flowText(card,'Hasil investasi',formatMoney(period.investmentResultRaw));
                flowText(card,'Return',period.returnAvailable ? `${Number(period.returnPercent).toFixed(2)}%` : 'Belum tersedia');
                flowText(card,'Metode','Modified Dietz'); if (!period.returnAvailable) flowText(card,'Alasan',period.reason);
            });
            const history=data.weeklyHistory || [];
            if (history.length) {
                const archived=node('details','card'); archived.append(node('summary','','Riwayat minggu selesai')); panel.append(archived);
                history.slice().reverse().forEach(period=>flowText(archived,new Date(period.endTimestamp).toLocaleDateString('id-ID',{timeZone:'Asia/Jakarta'}),period.returnAvailable ? `${Number(period.returnPercent).toFixed(2)}%` : 'Return tidak tersedia'));
            }
        } catch(error) { flowText(panel,'Laporan tidak dapat dimuat',error.message); }
    }

    function openResearchTiersModal() {
        if (deferViewRead(openResearchTiersModal, ...arguments)) return;
        openResearchTerminal();
        const packages = document.getElementById('research-packages');
        if (packages) { packages.open = true; packages.scrollIntoView({block:'start'}); }
    }

    function renderResearchPackages(parent) {
        try {
            const tiers = JSON.parse(bridge.getResearchTiers());
            if (!tiers.length) throw new Error('Paket belum dapat dimuat.');
            const current = tiers.find(t => t.isCurrent);
            if (!current) throw new Error('Status paket belum tersedia.');
            const summary = node('section', 'card research-summary');
            summary.append(node('h2', 'card-title', 'Riset · ' + current.title));
            if (current.level > 1) {
                flowText(summary, 'Aktif sampai', new Date(current.expiresAt).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}));
                const renew = node('label', 'research-renew');
                const toggle = node('input'); toggle.type = 'checkbox'; toggle.checked = current.autoRenewal;
                renew.append(node('span', '', 'Perpanjang otomatis'), toggle);
                const error = node('p', 'negative'); error.setAttribute('role', 'alert');
                toggle.onchange = () => {
                    const enabled = toggle.checked;
                    try {
                        const method = enabled ? 'resumeTerminalAutoRenewal' : 'cancelTerminalAutoRenewal';
                        const result = bridgeResult(method);
                        if (!result.success) throw new Error(result.message || 'Pengaturan belum tersimpan.');
                        current.autoRenewal = enabled; error.textContent = '';
                    } catch (err) { toggle.checked = current.autoRenewal; error.textContent = err.message; }
                };
                summary.append(renew, error);
            }
            parent.append(summary);
            const packages = node('details', 'card'); packages.id = 'research-packages';
            packages.append(node('summary', '', 'Paket & manfaat'));
            packages.append(node('p', 'muted', 'Dibayar dengan USD game. Masa aktif 30 hari game.'));
            tiers.filter(t => t.level > 1).forEach(t => {
                const card = node('section', 'research-package');
                card.append(node('h3', '', t.title), node('strong', '', t.feeUsd + ' / 30 hari game'), node('p', '', t.features));
                if (t.isCurrent) card.append(node('span', 'positive', 'Aktif'));
                else {
                    const buy = node('button', 'btn-primary', 'Pilih ' + t.title); buy.type = 'button';
                    applyCareerGate(buy, 'terminal');
                    const error = node('p', 'negative'); error.setAttribute('role', 'alert');
                    buy.onclick = () => {
                        try {
                            const result = bridgeResult('subscribeResearchTier', t.name);
                            if (!result.success) throw new Error(result.message || 'Langganan gagal.');
                            refreshSnapshot(); loadKeuanganView('radar');
                            playUiAccent(views.keuangan.querySelector('.research-summary'));
                        } catch (err) { error.textContent = err.message; }
                    };
                    card.append(buy, error);
                }
                packages.append(card);
            });
            parent.append(packages);
        } catch (error) { flowText(parent, 'Paket', error.message); }
    }

    function createHubGroup(title, eyebrow) {
        const card = node('section', 'card hub-group-card');
        const header = node('div', 'section-heading');
        if (eyebrow) header.append(node('span', 'eyebrow', eyebrow));
        header.append(node('h2', 'card-title', title));
        card.append(header);
        const list = node('div', 'hub-item-list');
        card.append(list);
        return { card, list };
    }

    function createHubRow(icon, title, desc, badgeText, onClick) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'hub-item-row';
        row.onclick = onClick;

        const left = node('div', 'hub-item-left');
        const iconDiv = node('div', 'hub-item-icon', icon);
        const textDiv = node('div', 'hub-item-text');
        textDiv.append(node('div', 'hub-item-title', title), node('div', 'hub-item-desc', desc));
        left.append(iconDiv, textDiv);

        const right = node('div', 'hub-item-right');
        if (badgeText) {
            right.append(node('span', 'hub-item-badge', badgeText));
        }
        right.append(node('span', 'hub-item-chevron', '›'));

        row.append(left, right);
        return row;
    }

    // =========================================================================
    // SINTESA TAB KE-5: PUSAT KEUANGAN, MAKRO & KALENDER STOCKBIT / BEI
    // =========================================================================

    let currentKeuanganSubtab = 'makro';
    let currentKalenderFilter = 'ALL';
    let currentKalenderDayOffset = 0;

    let financeRouteFocus = null;

    function returnToFinanceMenu() {
        switchTab('riset');
        document.getElementById('finance-route-' + financeRouteFocus)?.focus({preventScroll:true});
    }

    function openFinanceRoute(route) {
        financeRouteFocus = route;
        if (route === 'warta') { openResearchNewsFeedModal(); return; }
        if (route === 'kalender' && nativeCalendarEnabled) { loadKeuanganView('kalender'); return; }
        currentKeuanganSubtab = route;
        switchTab('keuangan');
    }

    function loadKeuanganView(activeSubtab, localCalendarOnly = false) {
        if (activeSubtab === 'kalender' && nativeCalendarEnabled) {
            try {
                const opened = bridgeResult('openNativeCalendar');
                if (!opened.success) throw new Error(opened.message);
                nativeCalendarVisible = true;
                pendingViewReads.delete(loadKeuanganView);
            } catch (error) { showGameToast('warning', 'Kalender belum dibuka', error.message || 'Coba lagi sebentar.'); }
            return;
        }
        if (['makro', 'radar', 'bank', 'kalender'].includes(activeSubtab)) currentKeuanganSubtab = activeSubtab;
        if (deferViewRead(loadKeuanganView, ...arguments)) return;
        if (!localCalendarOnly) refreshSnapshot();
        const view = views.keuangan;
        if (!view) return;

        if (!view.querySelector('#back-finance-menu')) {
            const back = node('button','btn-secondary','Kembali ke Keuangan & informasi');
            back.id = 'back-finance-menu';
            back.onclick = returnToFinanceMenu;
            view.prepend(back);
        }
        let subnav = view.querySelector('.keuangan-subnav');
        let content = document.getElementById('keuangan-subtab-content');
        if (!subnav || !content) {
            view.replaceChildren();
            const heading = node('div', 'page-heading');
            heading.innerHTML = '<div><h1 style="font-size:1.25rem; font-weight:700; color:#FFF; margin:0 0 10px 0;">Pusat Keuangan</h1></div>';
            subnav = node('div', 'keuangan-subnav');
            subnav.innerHTML = `
                <button class="subtab-pill" id="keuangan-subtab-makro" data-keuangan-subtab="makro">🌐 Iklim & Warta</button>
                <button class="subtab-pill" id="keuangan-subtab-radar" data-keuangan-subtab="radar">Riset</button>
                <button class="subtab-pill" id="keuangan-subtab-bank" data-keuangan-subtab="bank">🏦 Deposito Bank</button>
                <button class="subtab-pill" id="keuangan-subtab-kalender" data-keuangan-subtab="kalender">📅 Kalender</button>
            `;
            content = node('div');
            content.id = 'keuangan-subtab-content';
            view.append(heading, subnav, content);
        }

        subnav.querySelectorAll('.subtab-pill').forEach(btn => {
            const isTarget = btn.getAttribute('data-keuangan-subtab') === currentKeuanganSubtab;
            btn.classList.toggle('active', isTarget);
            btn.setAttribute('aria-pressed', String(isTarget));
        });

        const calendarFocus = localCalendarOnly && content.contains(document.activeElement)
            ? document.activeElement.dataset.calendarChoice : null;
        const previousRibbonScroll = localCalendarOnly ? content.querySelector('.calendar-ribbon')?.scrollLeft : null;
        content.replaceChildren();
        content.classList.toggle('calendar-agenda', currentKeuanganSubtab === 'kalender');

        if (currentKeuanganSubtab === 'makro') renderKeuanganMakro(content);
        else if (currentKeuanganSubtab === 'radar') renderKeuanganRadar(content);
        else if (currentKeuanganSubtab === 'bank') renderKeuanganBank(content);
        else if (currentKeuanganSubtab === 'kalender') {
            renderKeuanganKalender(content, localCalendarOnly);
            if (localCalendarOnly) {
                const ribbon = content.querySelector('.calendar-ribbon');
                if (ribbon && previousRibbonScroll != null) ribbon.scrollLeft = previousRibbonScroll;
                if (calendarFocus) content.querySelector(`[data-calendar-choice="${CSS.escape(calendarFocus)}"]`)?.focus({ preventScroll: true });
                playUiAccent(content.querySelector('.calendar-agenda-heading'));
            }
        }
    }

    window.finishNativeCalendar = destination => {
        nativeCalendarVisible = false;
        requestClockSync(true).catch(() => {});
        if (destination.startsWith('EARNINGS:')) {
            earningsOpen(destination.slice('EARNINGS:'.length), 'native-calendar', () => {
                try {
                    bridgeResult('openNativeCalendar');
                    nativeCalendarVisible = true;
                } catch (error) { showGameToast('warning', 'Kalender belum dibuka', error.message); }
            });
        } else if (destination === 'IPO') openIpoCenter();
        else if (destination === 'BANK') openFinanceRoute('bank');
        else if (destination === 'MARKET') switchTab('pasar');
        else if (currentTab === 'keuangan') returnToFinanceMenu();
        else document.getElementById('finance-route-kalender')?.focus({preventScroll:true});
    };

    let keuanganNewsFilter = 'all';

    function renderKeuanganMakro(parent) {
        let macro = { macroIndex: 5, macroLabel: 'Ekonomi Normal', depositRateAnnual: 6.75, loanRateAnnual: 10.75, sectorPieMultiplier: 1.0, ipoGainMultiplier: 1.1 };
        try {
            if (bridge.getMacroAndSynthesisState) {
                macro = JSON.parse(bridge.getMacroAndSynthesisState());
            }
        } catch (e) { console.warn('Gagal membaca state makro:', e); }

        const idx = macro.macroIndex || 5;

        // 1. Card Speedometer Makro
        const cardSpeedo = node('section', 'card');
        const topRow = node('div', 'flex-row');
        topRow.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;';
        topRow.append(node('span', 'eyebrow', 'IKLIM MAKROEKONOMI'), node('span', `m-tag ${idx >= 6 ? 'pos' : idx <= 3 ? 'neg' : 'neutral'}`, `Level ${idx}/9`));
        
        const titleBig = node('div', 'metric-hero', macro.macroLabel || `Level ${idx}`);
        titleBig.style.cssText = 'font-size:1.45rem; font-weight:700; color:var(--gold); margin:4px 0;';
        
        const subDesc = node('p', 'caption');
        subDesc.style.cssText = 'font-size:0.78rem; color:var(--text-secondary); line-height:1.45; margin-bottom:10px;';
        subDesc.textContent = idx >= 7 ? 'Pasar sedang booming ekstrem. Minat investor tinggi, gairah IPO membara, dan omzet sektor riil melesat.'
            : idx >= 5 ? 'Kondisi ekonomi bergairah dan stabil. Suku bunga perbankan melandai dan iklim usaha positif.'
            : 'Ekonomi dalam tekanan resesi. Suku bunga deposito tinggi untuk pengamanan kas modal.';

        const strip = node('div', 'macro-levels-strip');
        const colors = ['#FF5252','#FF7A52','#F59E0B','#D9B26A','#E3BD7F','#9BE3B0','#5FEAA8','#33EE9E','#14F195'];
        for (let i = 1; i <= 9; i++) {
            const b = node('i', i === idx ? 'cur' : '', String(i));
            b.style.background = colors[i - 1];
            if (i !== idx) b.style.opacity = '0.45';
            strip.append(b);
        }

        const scaleLabel = node('div', 'macro-levels-scale');
        scaleLabel.innerHTML = '<span>Resesi</span><span>Normal</span><span>Booming</span>';

        cardSpeedo.append(topRow, titleBig, subDesc, strip, scaleLabel);
        parent.append(cardSpeedo);

        // 2. Card Dampak Terhadap Keuangan Pemain
        const cardImpact = node('section', 'card');
        cardImpact.append(node('span', 'eyebrow', 'DAMPAK TERHADAP KEUANGANMU'));

        const grid = node('div');
        grid.style.cssText = 'display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:8px;';

        const mDep = node('div'); mDep.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:8px 10px;';
        mDep.innerHTML = `<small style="display:block; font-size:0.65rem; color:var(--text-secondary);">Bunga Acuan Deposito</small><strong style="display:block; font-size:1.05rem; color:var(--gold); margin-top:2px;">${Number(macro.depositRateAnnual || 6.75).toFixed(2)}%</strong><small style="font-size:0.65rem; color:${idx < 5 ? 'var(--positive)' : 'var(--text-muted)'};">${idx < 5 ? '▲ Bunga Tinggi' : '▼ Bunga Melandai'}</small>`;

        const mLoan = node('div'); mLoan.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:8px 10px;';
        mLoan.innerHTML = `<small style="display:block; font-size:0.65rem; color:var(--text-secondary);">Kredit Modal Bank</small><strong style="display:block; font-size:1.05rem; color:var(--gold); margin-top:2px;">${Number(macro.loanRateAnnual || 10.75).toFixed(2)}%</strong><small style="font-size:0.65rem; color:${idx >= 5 ? 'var(--positive)' : 'var(--negative)'};">${idx >= 5 ? '▼ Lebih Ringan' : '▲ Biaya Modal Naik'}</small>`;

        const mBiz = node('div'); mBiz.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:8px 10px;';
        const bizBonus = ((macro.sectorPieMultiplier || 1.0) - 1.0) * 100;
        mBiz.innerHTML = `<small style="display:block; font-size:0.65rem; color:var(--text-secondary);">Omzet Usaha Saya</small><strong style="display:block; font-size:1.05rem; color:var(--gold); margin-top:2px;">${Number(macro.sectorPieMultiplier || 1.0).toFixed(2)}×</strong><small style="font-size:0.65rem; color:${bizBonus >= 0 ? 'var(--positive)' : 'var(--negative)'};">${bizBonus >= 0 ? `▲ +${bizBonus.toFixed(1)}%` : `▼ ${bizBonus.toFixed(1)}%`}</small>`;

        const mIpo = node('div'); mIpo.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:8px 10px;';
        mIpo.innerHTML = `<small style="display:block; font-size:0.65rem; color:var(--text-secondary);">Gairah Listing IPO</small><strong style="display:block; font-size:1.05rem; color:var(--gold); margin-top:2px;">${Number(macro.ipoGainMultiplier || 1.1).toFixed(2)}×</strong><small style="font-size:0.65rem; color:var(--positive);">▲ Minat Pasar Kuat</small>`;

        grid.append(mDep, mLoan, mBiz, mIpo);
        cardImpact.append(grid);
        parent.append(cardImpact);

        // 3. PUSAT KONSOLIDASI SENTIMEN & BERITA PASAR (Eksklusif di Tab Keuangan)
        const newsSection = node('section', 'card');
        newsSection.style.borderColor = 'rgba(20,241,149,0.35)';

        const newsHeader = node('div', 'section-heading');
        newsHeader.style.marginBottom = '8px';
        newsHeader.innerHTML = `
            <div>
                <span class="eyebrow" style="color:var(--teal);">PUSAT SENTIMEN & BERITA BURSA</span>
                <h3 style="font-size:1.05rem; color:#FFF; margin-top:2px;">Warta Pasar Hari Ini</h3>
            </div>
        `;
        newsSection.append(newsHeader);

        const filterBar = node('div', 'news-filters');
        filterBar.style.cssText = 'display:flex; gap:6px; margin-bottom:10px; overflow-x:auto;';
        const fAll = node('button', `subtab-pill ${keuanganNewsFilter === 'all' ? 'active' : ''}`, 'Semua Warta');
        const fGood = node('button', `subtab-pill ${keuanganNewsFilter === 'good' ? 'active' : ''}`, '▲ Kabar Baik');
        const fBad = node('button', `subtab-pill ${keuanganNewsFilter === 'bad' ? 'active' : ''}`, '▼ Kabar Buruk');
        filterBar.append(fAll, fGood, fBad);
        newsSection.append(filterBar);

        const newsContainer = node('div');

        const renderNewsInPlace = () => {
            fAll.className = 'subtab-pill' + (keuanganNewsFilter === 'all' ? ' active' : '');
            fGood.className = 'subtab-pill' + (keuanganNewsFilter === 'good' ? ' active' : '');
            fBad.className = 'subtab-pill' + (keuanganNewsFilter === 'bad' ? ' active' : '');
            for (const button of [fAll, fGood, fBad])
                button.setAttribute('aria-pressed', String(button.classList.contains('active')));
            newsContainer.replaceChildren();

            try {
                if (bridge.getResearchFeed) {
                    const rf = JSON.parse(bridge.getResearchFeed());
                    if (rf && Array.isArray(rf.news) && rf.news.length > 0) {
                        rememberNews(rf.news);
                        let filtered = rf.news.filter(n => !n.releaseId);
                        if (keuanganNewsFilter === 'good') filtered = filtered.filter(n => Number(n.sentimentImpact) > 0 || n.direction === 'POSITIF');
                        else if (keuanganNewsFilter === 'bad') filtered = filtered.filter(n => Number(n.sentimentImpact) < 0 || n.direction === 'NEGATIF');

                        if (!filtered.length) {
                            newsContainer.innerHTML = '<p style="font-size:0.8rem; color:var(--text-muted); margin:8px 0;">Belum ada berita pada kategori ini.</p>';
                        } else {
                            filtered.forEach(n => {
                                const nBox = node('button', 'warta-compact');
                                nBox.type = 'button';
                                const copy = node('span', 'warta-copy');
                                const publishedAt = n.publishedAt == null ? 'Waktu belum tersedia' : new Date(Number(n.publishedAt))
                                    .toLocaleString('id-ID', {timeZone:'Asia/Jakarta', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'}) + ' WIB';
                                copy.append(
                                    node('span', 'eyebrow', [n.categoryLabel, n.affectedSector, n.relatedTicker].filter(Boolean).join(' · ')),
                                    node('strong', '', n.headline || n.title),
                                    node('small', '', publishedAt),
                                    node('span', 'change-pill', [n.direction, n.estimatedRange].filter(Boolean).join(' · '))
                                );
                                nBox.append(newsThumbnail(n), copy);
                                nBox.onclick = () => openNewsDetail(n);
                                newsContainer.append(nBox);
                            });
                        }
                    } else {
                        newsContainer.innerHTML = '<p style="font-size:0.8rem; color:var(--text-muted); margin:8px 0;">Belum ada kabar pasar yang terbit saat ini.</p>';
                    }
                }
            } catch (err) {
                newsContainer.innerHTML = `<p style="font-size:0.8rem; color:var(--negative);">Galat memuat berita: ${err.message}</p>`;
            }
        };

        fAll.onclick = () => { keuanganNewsFilter = 'all'; renderNewsInPlace(); };
        fGood.onclick = () => { keuanganNewsFilter = 'good'; renderNewsInPlace(); };
        fBad.onclick = () => { keuanganNewsFilter = 'bad'; renderNewsInPlace(); };
        renderNewsInPlace();

        newsSection.append(newsContainer);
        parent.append(newsSection);

        // 4. Evaluasi Kuartal
        const cardEval = node('section', 'card');
        cardEval.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                <span class="eyebrow">EVALUASI SIKLUS KUARTAL</span>
                <strong style="font-size:0.8rem; color:var(--gold);">Otomatis Bergulir</strong>
            </div>
            <p style="font-size:0.74rem; color:var(--text-secondary); line-height:1.45; margin-top:4px;">
                Evaluasi tingkat makro (Level 1..9) dievaluasi otomatis pada hari pertama setiap kuartal (1 Jan, 1 Apr, 1 Jul, 1 Okt) berdasarkan tren harga saham unggulan.
            </p>
        `;
        parent.append(cardEval);
    }

    function renderKeuanganRadar(parent) {
        renderResearchPackages(parent);
        let radarData;
        try {
            radarData = bridgeResult('getFundamentalRadar');
        } catch (error) { flowText(parent, 'Radar belum tersedia', error.message); return; }
        const coverage = node('p', 'research-coverage');
        coverage.textContent = `${Number(radarData.totalUndervalued ?? 0)} saham di bawah nilai wajar · ${Number(radarData.totalEligible ?? 0)} saham terbuka sesuai level Anda.`;
        parent.append(coverage);

        // 2. List Saham Diskon
        const listCard = node('section', 'card');
        listCard.append(node('span', 'eyebrow', 'RADAR SAHAM DISKON MURAH'));

        const items = radarData.items || [];
        if (items.length === 0) {
            emptyState(listCard, 'Belum ada sinyal diskon', 'Tidak ada saham terbuka di bawah estimasi nilai wajar.');
        } else {
            items.forEach((item, idx) => {
                const sRow = node('div');
                sRow.style.cssText = `display:flex; align-items:center; gap:10px; padding:10px 0; ${idx > 0 ? 'border-top:1px solid var(--divider);' : ''} cursor:pointer;`;
                
                const tk = createIssuerLogo(item);

                const mid = node('div');
                mid.style.cssText = 'flex:1; min-width:0;';
                mid.innerHTML = `
                    <strong style="display:block; font-size:0.86rem; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${item.name}</strong>
                    <small style="display:block; font-size:0.7rem; color:var(--text-muted);">${item.currentPrice} → Wajar: ${formatMoney(item.intrinsicValue, item.id?.startsWith('US:') ? 'USD' : 'IDR')}</small>
                `;

                const right = node('div');
                right.style.cssText = 'text-align:right; flex-shrink:0;';
                const sigClass = item.signal === 'STRONG_BUY' ? 'pos' : item.signal === 'BUY' ? 'pos' : 'neutral';
                const gapNum = Number(item.gapRatePercent);
                const gapSign = gapNum > 0 ? '+' : '';
                right.innerHTML = `
                    <strong style="display:block; font-size:0.9rem; color:${gapNum >= 0 ? 'var(--positive)' : 'var(--text-secondary)'};">${gapSign}${item.gapRatePercent}%</strong>
                    <span class="m-tag ${sigClass}" style="font-size:0.62rem;">${item.signal || 'BUY'}</span>
                `;

                sRow.append(tk, mid, right);
                sRow.onclick = () => navigateToStockMarketDetail(item.id, item.ticker, 'IDX');
                listCard.append(sRow);

                if (item.lockedFloatRatio >= 0.3) {
                    const squeezeNote = node('div');
                    squeezeNote.style.cssText = 'background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.3); border-radius:6px; padding:4px 8px; font-size:0.68rem; color:var(--warning); margin-bottom:8px;';
                    squeezeNote.innerHTML = `⚠️ <b>Barang Langka:</b> ${(item.lockedFloatRatio * 100).toFixed(0)}% saham beredar telah diborong habis. Harga jual ditarik naik oleh bursa.`;
                    listCard.append(squeezeNote);
                }
            });
        }
        parent.append(listCard);
        const tools = node('details', 'card');
        tools.append(node('summary', '', 'Alat riset'));
        renderResearchTools(tools);
        parent.append(tools);
    }

    function renderKeuanganBank(parent) {
        let activeDeps = [];
        let depProducts = [];
        try {
            if (bridge.getActiveTimeDeposits) activeDeps = JSON.parse(bridge.getActiveTimeDeposits());
            if (bridge.getTimeDepositProducts) depProducts = JSON.parse(bridge.getTimeDepositProducts());
        } catch (e) { console.warn('Gagal membaca data deposito:', e); }

        // 1. Ringkasan Kas Terkunci Deposito
        let totalPrincipal = 0;
        let totalAccrued = 0;
        activeDeps.forEach(d => {
            totalPrincipal += Number(d.principalRaw || 0);
            totalAccrued += Number(d.accruedInterestRaw || 0);
        });

        const heroCard = node('section', 'card');
        heroCard.id = 'bank-deposit-summary';
        heroCard.append(node('span', 'eyebrow', 'DANA TERKUNCI DI PERBANKAN'));
        const hBig = node('div', 'metric-hero', activeDeps.length > 0 ? `Rp ${totalPrincipal.toLocaleString('id-ID')}` : 'Rp 0');
        hBig.style.cssText = 'font-size:1.5rem; font-weight:700; color:var(--gold); margin:4px 0;';
        const hSub = node('p', 'caption');
        hSub.style.cssText = 'font-size:0.75rem; color:var(--text-secondary);';
        hSub.innerHTML = `${activeDeps.length} Deposito Aktif · Bunga Berjalan <b style="color:var(--positive);">+Rp ${totalAccrued.toLocaleString('id-ID')}</b>`;
        heroCard.append(hBig, hSub);
        parent.append(heroCard);

        // 2. Deposito Aktif
        if (activeDeps.length > 0) {
            const actCard = node('section', 'card');
            actCard.append(node('span', 'eyebrow', `DEPOSITO AKTIF (${activeDeps.length})`));
            activeDeps.forEach((d, idx) => {
                const dBox = node('div');
                dBox.style.cssText = `padding:10px 0; ${idx > 0 ? 'border-top:1px solid var(--divider);' : ''}`;
                dBox.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <strong style="font-size:0.86rem; color:var(--text);">${d.bankName}</strong>
                        <span class="m-tag ${d.isMatured ? 'pos' : 'neutral'}">${d.annualInterestRate} Kontrak</span>
                    </div>
                    <div style="font-size:0.72rem; color:var(--text-secondary); margin-top:2px;">
                        Pokok: ${d.principal} · Sisa: ${d.tenorSessions || d.tenorDays} Hari Bursa (${d.isMatured ? 'Sudah Jatuh Tempo' : 'Sedang Berjalan'})
                    </div>
                `;
                const btnW = node('button', d.isMatured ? 'btn-primary' : 'btn-secondary', d.isMatured ? 'Cairkan Pokok & Bunga Penuh' : 'Tarik Dini (Bunga Hangus)');
                btnW.style.cssText = 'width:100%; min-height:40px; margin-top:8px; font-size:0.78rem; font-weight:700;';
                btnW.onclick = () => {
                    const proceedWithdrawal = () => {
                        try {
                            const res = JSON.parse(bridge.withdrawTimeDeposit(JSON.stringify({ depositId: d.id })));
                            if (res.success) {
                                showGameToast('success', 'Pencairan Berhasil', 'Pokok deposito berhasil diproses ke kas IDR Anda.');
                                refreshSnapshot();
                                loadKeuanganView('bank');
                                playUiAccent(document.getElementById('bank-deposit-summary'));
                            } else showGameToast('error', 'Pencairan Gagal', res.message || 'Pencairan ditolak bank.');
                        } catch (err) { showGameToast('error', 'Galat Pencairan', err.message); }
                    };
                    if (!d.isMatured) {
                        showConfirmModal('Tarik Deposito Lebih Awal', 'Jika dicairkan sebelum jatuh tempo, seluruh bunga akrual akan hangus. Tetap cairkan?', proceedWithdrawal);
                    } else {
                        proceedWithdrawal();
                    }
                };
                dBox.append(btnW);
                actCard.append(dBox);
            });
            parent.append(actCard);
        }

        // 3. Buka Deposito Baru
        const newCard = node('section', 'card');
        newCard.append(node('span', 'eyebrow', 'BUKA DEPOSITO BANK BARU'));
        const subNote = node('p', 'caption');
        subNote.style.cssText = 'font-size:0.72rem; color:var(--text-secondary); margin:4px 0 10px 0;';
        subNote.textContent = 'Pilih tenor hari bursa. Suku bunga otomatis menyesuaikan iklim makroekonomi saat penempatan.';
        newCard.append(subNote);

        depProducts.forEach(p => {
            const pBox = node('div');
            pBox.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:10px 12px; margin-bottom:8px; border:1px solid var(--border);';
            pBox.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center;">
                    <strong style="font-size:0.86rem; color:var(--text);">${p.bankName}</strong>
                    <span class="m-tag pos">${p.annualInterestRate} p.a.</span>
                </div>
                <div style="font-size:0.72rem; color:var(--text-secondary); margin:3px 0 8px 0;">
                    Tenor: <b>${p.tenorSessions || p.tenorDays} Hari Bursa</b> · Minimal: <b>${p.minPlacement}</b>
                </div>
            `;
            const btnOpen = node('button', 'btn-primary', `Tempatkan di ${p.bankName} →`);
            btnOpen.style.cssText = 'width:100%; min-height:40px; font-size:0.78rem; font-weight:700;';
            btnOpen.onclick = () => {
                showPromptModal('Buka Deposito Bank', `Masukkan nominal penempatan deposito di ${p.bankName} (Minimal ${p.minPlacement}):`, '10000000', (nominal) => {
                    try {
                        const res = JSON.parse(bridge.openTimeDeposit(JSON.stringify({ productId: p.id, amount: String(nominal) })));
                        if (res.success) {
                            showGameToast('success', 'Deposito Berhasil Dibuka', `Penempatan ${p.bankName} sebesar ${formatMoney(nominal)} aktif.`);
                            refreshSnapshot();
                            loadKeuanganView('bank');
                        } else showGameToast('error', 'Gagal Membuka Deposito', res.message || 'Penempatan ditolak bank.');
                    } catch (err) { showGameToast('error', 'Galat Penempatan', err.message); }
                });
            };
            pBox.append(btnOpen);
            newCard.append(pBox);
        });
        parent.append(newCard);

        // 4. Fasilitas Pinjaman & Asuransi Portofolio
        const extraCard = node('section', 'card');
        extraCard.append(node('span', 'eyebrow', 'FASILITAS KREDIT & PROTEKSI'));
        
        const loanRow = node('div');
        loanRow.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:10px 0;';
        loanRow.innerHTML = `<div><strong style="font-size:0.84rem; color:var(--text);">Pinjaman Modal Kerja Bank</strong><br><small style="font-size:0.7rem; color:var(--text-secondary);">Tenor 7, 14, 30 hari untuk daya ungkit trading</small></div>`;
        const btnLoan = node('button', 'btn-secondary', 'Kelola Pinjaman');
        btnLoan.style.cssText = 'min-height:36px; padding:6px 12px; font-size:0.74rem; font-weight:700;';
        btnLoan.onclick = () => openLoansModal();
        loanRow.append(btnLoan);

        const insRow = node('div');
        insRow.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-top:1px solid var(--divider);';
        insRow.innerHTML = `<div><strong style="font-size:0.84rem; color:var(--text);">Asuransi Portofolio (Anti-Crash)</strong><br><small style="font-size:0.7rem; color:var(--text-secondary);">Ganti rugi 80% saat pasar bursa anjlok keras (> 5%)</small></div>`;
        const btnIns = node('button', 'btn-secondary', 'Beli Polis');
        btnIns.style.cssText = 'min-height:36px; padding:6px 12px; font-size:0.74rem; font-weight:700;';
        btnIns.onclick = () => openPortfolioInsuranceModal();
        insRow.append(btnIns);

        extraCard.append(loanRow, insRow);
        parent.append(extraCard);
    }

    let currentKalenderViewMode = 'BY_DAY';

    let calendarAgendaCache = null;

    function renderKeuanganKalender(parent, reuseAgenda = false) {
        let agenda;
        try {
            const today = gameDateKey(Number(latestSnapshot?.clock?.timestamp) || anchorGameTimestamp);
            const validCache = calendarAgendaCache?.runId === latestSnapshot?.runId && calendarAgendaCache?.today === today;
            agenda = reuseAgenda && validCache ? calendarAgendaCache : bridgeResult('getCalendarAgenda');
            if (!agenda.success || !Array.isArray(agenda.events)) throw new Error(agenda.message || 'Agenda belum dapat dimuat.');
            calendarAgendaCache = agenda;
        } catch (error) {
            emptyState(parent, 'Kalender belum dimuat', error.message);
            const retry = node('button', 'btn-secondary', 'Coba lagi');
            retry.onclick = () => loadKeuanganView('kalender');
            parent.append(retry);
            return;
        }
        parent.dataset.calendarDate = agenda.today;
        const events = agenda.events;
        const scheduled = events.find(event => event.action === 'EARNINGS' && event.status === 'Terjadwal');
        if (scheduled) nextEarnings = {at:scheduled.releaseAt, runId:agenda.runId};
        const matches = (event, date) => (!date || (event.startDate <= date && date <= event.endDate))
            && (currentKalenderFilter === 'ALL' || event.category === currentKalenderFilter);
        const formatDate = value => new Date(value + 'T12:00:00+07:00').toLocaleDateString('id-ID',
            {timeZone:'Asia/Jakarta',day:'numeric',month:'short',year:'numeric'});
        const modeBar = node('div', 'subtab-pills-bar calendar-mode-bar');
        [['BY_DAY','📅 Pilih Hari'],['ALL_DAYS','📋 Urutkan Semua Hari']].forEach(([mode, label]) => {
            const button = node('button', 'subtab-pill', label);
            button.dataset.calendarChoice = mode;
            button.type = 'button'; button.classList.toggle('active', currentKalenderViewMode === mode);
            button.setAttribute('aria-pressed', String(currentKalenderViewMode === mode));
            button.onclick = () => {
                if (currentKalenderViewMode === mode) return;
                currentKalenderViewMode = mode;
                loadKeuanganView('kalender', true);
            };
            modeBar.append(button);
        });
        parent.append(modeBar);
        const selectedDate = gameDateKey(Number(agenda.timestamp) + currentKalenderDayOffset * 86400000);
        if (currentKalenderViewMode === 'BY_DAY') {
            const ribbon = node('div', 'calendar-ribbon');
            [-1,0,1,2,3,4].forEach(offset => {
                const date = gameDateKey(Number(agenda.timestamp) + offset * 86400000);
                const target = new Date(date + 'T12:00:00+07:00');
                const label = offset === -1 ? 'KEMARIN' : offset === 0 ? 'HARI INI' : offset === 1 ? 'BESOK'
                    : target.toLocaleDateString('id-ID', {timeZone:'Asia/Jakarta',weekday:'short'}).toUpperCase();
                const button = node('button', `day-card ${currentKalenderDayOffset === offset ? 'active' : ''}`);
                button.dataset.calendarChoice = 'day-' + offset;
                button.type = 'button'; button.setAttribute('aria-label', label + ' ' + formatDate(date));
                button.setAttribute('aria-pressed', String(currentKalenderDayOffset === offset));
                button.append(node('small','',label),node('strong','',target.toLocaleDateString('id-ID',{timeZone:'Asia/Jakarta',day:'numeric'})));
                if (events.some(event => matches(event, date))) button.append(node('span','day-dot'));
                button.onclick = () => {
                    if (currentKalenderDayOffset === offset) return;
                    currentKalenderDayOffset = offset;
                    loadKeuanganView('kalender', true);
                };
                ribbon.append(button);
            });
            parent.append(ribbon);
        }
        const filters = node('div', 'cal-filters');
        [['ALL','Semua'],['IPO','🚀 IPO'],['DIV','💰 Dividen'],['DEP','🏦 Bank'],['EARN','📊 Laporan'],['MACRO','🏛️ Makro']].forEach(([category,label]) => {
            const button = node('button', `cal-chip ${currentKalenderFilter === category ? 'active' : ''}`, label);
            button.dataset.calendarChoice = category;
            button.type = 'button'; button.setAttribute('aria-pressed',String(currentKalenderFilter === category));
            button.onclick = () => {
                if (currentKalenderFilter === category) return;
                currentKalenderFilter = category;
                loadKeuanganView('kalender', true);
            };
            filters.append(button);
        });
        parent.append(filters);
        const heading = node('div', 'card calendar-agenda-heading');
        heading.append(node('strong','',currentKalenderViewMode === 'ALL_DAYS' ? 'Seluruh agenda · urut tanggal' : 'Agenda · ' + formatDate(selectedDate)));
        parent.append(heading);
        const visible = events.filter(event => matches(event, currentKalenderViewMode === 'BY_DAY' ? selectedDate : null));
        visible.forEach(event => {
            const kind = {IPO:['ipo','🚀'],DIV:['dividend','💰'],DEP:['bank','🏦'],EARN:['','📊'],MACRO:['macro','🏛️']}[event.category];
            const card = node('div', 'agenda-card ' + kind[0]);
            card.dataset.eventId = event.id; card.dataset.eventDate = event.startDate;
            const info = node('div', 'agenda-info');
            info.append(node('b','',event.title),node('small','',formatDate(event.startDate)
                + (event.endDate !== event.startDate ? '–' + formatDate(event.endDate) : '')),
                node('small','',event.status),node('small','',event.details));
            card.append(node('div','agenda-icon',kind[1]),info);
            if (event.action) {
                const action = node('div','agenda-action');
                const label = event.action === 'IPO' && currentKalenderViewMode === 'BY_DAY' && selectedDate !== agenda.today
                    ? 'Lihat IPO' : event.actionLabel;
                const button = node('button','btn-mini',label); button.type = 'button';
                button.onclick = () => event.action === 'EARNINGS' ? earningsOpen(event.releaseId, 'calendar',
                    () => earningsReturnCalendar(event.startDate), button) : event.action === 'IPO' ? openIpoCenter() : event.action === 'BANK'
                    ? loadKeuanganView('bank') : switchTab('pasar');
                action.append(button); card.append(action);
            }
            parent.append(card);
        });
        if (!visible.length) emptyState(parent, 'Tidak ada agenda', 'Tidak ada agenda untuk kategori dan tanggal yang dipilih.');
    }


    function loadRisetView() {
        if (deferViewRead(loadRisetView)) return;
        refreshSnapshot();
        const view = views.riset;
        view.replaceChildren();

        const finance = createHubGroup('Keuangan & informasi');
        for (const [id, icon, title, description] of [
            ['radar','⌕','Riset','Paket dan alat riset saham'],
            ['bank','◆','Deposito','Simpan kas dengan pilihan tenor'],
            ['kalender','▦','Kalender','Lihat agenda pasar'],
            ['makro','◉','Iklim','Lihat kondisi ekonomi game'],
            ['warta','▤','Warta','Baca berita pasar']
        ]) {
            const link = createHubRow(icon,title,description,null,() => openFinanceRoute(id));
            link.id = 'finance-route-' + id;
            finance.list.append(link);
        }

        // 0. Header Ringkas Tab Lainnya
        const headerCard = node('section', 'card', '');
        headerCard.style.padding = '14px 16px';
        headerCard.style.marginBottom = '12px';
        let pRank = latestSnapshot?.career?.title || 'Novice Trader';
        let pLevel = latestSnapshot?.playerProgress?.level ?? 1;
        try {
            if (!latestSnapshot?.career?.title && bridge.getPlayerProfile) {
                const prof = JSON.parse(bridge.getPlayerProfile());
                if (prof.careerRankLabel || prof.careerRank) pRank = prof.careerRankLabel || prof.careerRank;
            }
            if (latestSnapshot?.playerProgress?.level == null && bridge.getPlayerProgress) {
                const prog = JSON.parse(bridge.getPlayerProgress());
                if (prog.level != null) pLevel = prog.level;
            }
        } catch(e) {}
        headerCard.innerHTML = `
            <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:space-between; align-items:center;">
                <div>
                    <h1 style="font-size:1.15rem; color:var(--text); margin:0;">Menu & Pengaturan</h1>
                </div>
                <span class="m-tag neutral" style="font-size:0.75rem;">Lv.${pLevel} · ${pRank}</span>
            </div>
        `;
        view.append(headerCard);
        view.append(finance.card);

        // Group 1: Profil & Karier
        const g1 = createHubGroup('Profil & Karier');
        g1.list.append(
            createHubRow('👤', 'Profil Trader', 'Ubah nama akun dan lihat statistik performamu', pRank, () => openPlayerProfileModal()),
            createHubRow('🎨', 'Avatar & Ikon Profil', 'Pilih ikon avatar untuk profil investor Anda', null, () => openAvatarPickerModal()),
            createHubRow('🏆', 'Pencapaian & XP', 'Daftar lencana dan progres kenaikan level', `Level ${pLevel}`, () => openAchievementsModal()),
            createHubRow('🎯', 'Gaya Trading', 'Analisis kebiasaan dan gaya investasimu di bursa', null, () => openInvestorArchetypeModal()),
            createHubRow('🌟', 'Warisan Prestise', 'Mulai Era Baru dengan lencana kosmetik prestise & modal awal Rp 50 Juta', null, () => openPrestigeModal())
        );
        view.append(g1.card);

        // Group 2: Tantangan & Peringkat
        const g2 = createHubGroup('Tantangan & Peringkat');
        g2.list.append(
            createHubRow('📋', 'Misi Tantangan', 'Target harian dan mingguan berhadiah kas & XP', null, () => openPeriodicMissionsModal()),
            createHubRow('🥇', 'Liga & Peringkat', 'Bersaing mengejar cuan melawan trader lain', null, () => openLeagueAndRivalModal()),
            createHubRow('⚔️', 'Duel Bos Taipan', 'Tantang 4 bos pasar dalam adu cuan saham', null, () => openMarketBossModal())
        );
        view.append(g2.card);

        // Group 3: Teknologi, Riset & Booster
        const g3 = createHubGroup('Teknologi, Riset & Booster');
        g3.list.append(
            createHubRow('🖥️', 'Terminal Riset & Kelola Paket', 'Akses warta intelijen pasar, radar saham diskon, dan kelola paket langganan', null, () => openResearchTerminal()),
            createHubRow('🌳', 'Pohon Teknologi', 'Buka automasi order dan diskon komisi broker', null, () => openTechTreeModal()),
            createHubRow('⚡', 'Fasilitas Trading', 'Manfaat sementara dan sisa penggunaan', null, () => openResearchBoostersModal())
        );
        view.append(g3.card);

        // Group 4: Bantuan & Pengaturan Akun
        const g4 = createHubGroup('Bantuan & Pengaturan Akun');
        g4.list.append(
            createHubRow('📖', 'Panduan Bermain', 'Aturan bursa 48x, istilah saham, dan tips cuan', null, () => openTutorialModal()),
            createHubRow('⏱️', 'Jadwal Sesi Bursa', 'IDX dan US buka 24 jam; periksa jam game', null, () => openClockSyncModal()),
            createHubRow('💾', 'Simpan Data (Save)', 'Cadangkan dan pulihkan data permainan', null, () => openSaveManagementModal()),
            createHubRow('🔔', 'Notifikasi Android', 'Kategori, bunyi, dan jam tenang', null, () => openNotificationSettingsModal()),
            createHubRow('🔔', 'Kotak Pesan', 'Riwayat transaksi dan pengumuman bursa', null, () => openNotificationHistoryModal()),
            createHubRow('🔄', 'Mulai Ulang Game', 'Hapus semua progres dan mulai karier baru dari awal', null, () => openNewGameConfirmationModal())
        );
        g4.list.append(createHubRow('▤', 'Version', 'Catatan pembaruan game', null, openVersionHistory));
        view.append(g4.card);
    }

    const versionHistory = [
        {
            version: '1.01',
            status: 'Kandidat',
            changes: [
                'Riwayat IPO punya subtab sendiri. Daftar penawaran langsung terlihat ketika e-IPO dibuka.',
                'Tombol kembali dari detail pesanan membawa kamu kembali ke Riwayat IPO.',
                'Menu Version menampilkan catatan pembaruan game per versi.',
                'Denda pinjaman dikenakan sebesar 5% sederhana setelah pokok cicilan tertunggak 24 jam nyata. Bunga pinjaman dicatat terpisah.',
                'Sebelum mendirikan usaha, lihat perkiraan biaya dan daya tahan kas. Ringkasan usaha dan laporan offline menampilkan tunggakan serta akses ke tindakan pemulihan.',
                'Layar Karier menunjukkan gaji, syarat promosi, dan misi siap klaim. Sponsor menjelaskan reset tengah malam WIB nyata dan rentetan hari game.'
            ]
        },
        {
            version: '1.0',
            status: 'Kandidat lokal',
            changes: [
                'Paket dasar Game Saham 2D Portrait memuat pasar saham, portofolio, bisnis, dan karier trader.'
            ]
        }
    ];

    function openVersionHistory() {
        const panel = showFlow('Version');
        for (const release of versionHistory) {
            const card = node('section', 'card');
            const title = node('h2', 'card-title', 'Versi ' + release.version);
            const list = node('ul');
            list.style.paddingInlineStart = '1.2em';
            for (const change of release.changes) list.append(node('li', '', change));
            card.append(title, node('p', 'flow-intro', release.status), list);
            panel.append(card);
        }
    }

    function openPrestigeModal() {
        if (deferViewRead(openPrestigeModal, ...arguments)) return;
        const panel = showFlow('Era Baru & Prestise');
        playUiEntrance(panel, 160, 0);
        panel.setAttribute('data-modal-id', 'prestige-modal');
        flowText(panel, 'Informasi Era Baru', 'Masuki Era Baru untuk mereset perjalanan aktif. Sebagai bukti pencapaian karier, Anda memperoleh lencana kosmetik Era Baru dan memulai kembali dengan modal kas Rp 50.000.000.');

        if (!bridge.getPrestigeStatus) {
            flowText(panel, 'Status', 'Layanan prestise belum tersedia.');
            return;
        }

        try {
            const pres = JSON.parse(bridge.getPrestigeStatus());
            const isEligible = Boolean(pres.eligible);

            const card = node('section', 'card');
            const meta = node('div', 'section-heading');
            meta.append(node('span', 'eyebrow', 'Status Kelayakan'), node('span', isEligible ? 'badge-owned' : 'badge-pledged', isEligible ? 'Memenuhi Syarat' : 'Belum Terbuka'));
            card.append(meta, node('h2', 'card-title', isEligible ? 'Siap Memulai Era Baru' : 'Persyaratan Belum Terpenuhi'));

            flowText(card, 'Pangkat yang diperlukan', pres.requiredRank || 'Belum tersedia');
            flowText(card, 'Hari perjalanan berjalan', `${pres.runDays || 0} hari game`);
            flowText(card, 'Bonus Era Baru', pres.prestigeBonus || 'Badge kosmetik Era Baru');
            panel.append(card);

            const checklistCard = node('section', 'card');
            checklistCard.append(node('h2', 'card-title', 'Checklist Persyaratan'));
            const blockers = pres.blockers || [];
            if (blockers.length === 0) {
                checklistCard.append(node('p', 'notice', isEligible ? 'Seluruh persyaratan telah terpenuhi. Anda dapat memulai Era Baru kapan saja.' : 'Rincian persyaratan belum tersedia.'));
            } else {
                blockers.forEach(b => {
                    const row = node('div', 'data-row');
                    row.append(node('span', 'negative', 'Belum Terpenuhi'), node('strong', '', b));
                    checklistCard.append(row);
                });
            }
            panel.append(checklistCard);

            const impactCard = node('section', 'card');
            impactCard.append(node('h2', 'card-title', 'Dampak Siklus Era Baru'));
            flowText(impactCard, 'Yang direset', pres.reset || 'Kas pribadi, posisi portofolio, anak usaha, dan level XP run berjalan.');
            flowText(impactCard, 'Yang dipertahankan', pres.retained || 'Nama identitas pemain, preferensi akun, statistik lifetime, dan lencana pencapaian.');
            flowText(impactCard, 'Proteksi data', 'Sistem secara otomatis membuat cadangan aman sebelum reset dijalankan.');
            panel.append(impactCard);

            const actions = node('section', 'card');
            actions.append(node('h3', 'card-title', 'Tindakan Prestise'));

            if (isEligible) {
                const confirmBtn = node('button', 'btn-primary', 'Konfirmasi & Masuk Era Baru');
                confirmBtn.type = 'button';
                confirmBtn.style.marginTop = '10px';
                confirmBtn.onclick = () => {
                    if (!confirm('PERINGATAN ERA BARU:\nApakah Anda yakin ingin memulai Era Baru sekarang? Portofolio dan anak usaha saat ini akan direset untuk siklus prestise baru.')) return;
                    confirmBtn.disabled = true;
                    confirmBtn.textContent = 'Memproses Era Baru...';
                    try {
                        const reqId = 'PRESTIGE-' + Date.now();
                        const res = JSON.parse(bridge.confirmPrestige(JSON.stringify({ requestId: reqId, runId: pres.runId })));
                        if (res && res.success !== false) {
                            showGameToast('success', 'Era Baru Dimulai!', res.message || 'Progres telah diperbarui ke siklus prestise.');
                            refreshSnapshot();
                            setTimeout(() => { closeFlow(); loadRisetView(); }, 1200);
                        } else {
                            throw new Error(res.message || 'Gagal memulai Era Baru');
                        }
                    } catch(err) {
                        confirmBtn.disabled = false;
                        confirmBtn.textContent = 'Konfirmasi & Masuk Era Baru';
                        showGameToast('info', 'Prestise Ditolak', err.message);
                    }
                };
                actions.append(confirmBtn);
            } else {
                actions.append(node('p', 'notice', 'Pintu Era Baru masih terkunci. Tingkatkan pangkat karier dan penuhi seluruh checklist persyaratan di atas untuk membuka opsi ini.'));
            }
            panel.append(actions);
        } catch(e) {
            flowText(panel, 'Gagal memuat status prestise', e.message);
        }
    }

    function openDailySponsorModal() {
        if (deferViewRead(openDailySponsorModal, ...arguments)) return;
        const panel = showFlow('Hadiah Sponsor Harian');
        panel.setAttribute('data-modal-id', 'daily-sponsor-modal');

        const card = node('section', 'card');
        card.append(node('h2', 'card-title', 'Klaim dana sponsor'));
        const sponsor = latestDailySponsor || {};
        flowText(card, 'Dana sponsor', sponsor.grantAmountFormatted).querySelector('strong').id = 'sponsor-modal-amount';
        flowText(card, 'Reset klaim', 'Pukul 00.00 WIB dunia nyata');
        flowText(card, 'Kalender rentetan', 'Hari game · 1 hari game = 30 menit nyata');
        flowText(card, 'Rentetan saat ini', null).querySelector('strong').id = 'sponsor-modal-streak';
        card.append(node('p', 'notice', 'Pergantian hari game memengaruhi rentetan. Klaim berikutnya mengikuti tengah malam dunia nyata.'));
        const claim = node('button', 'btn-primary', 'Klaim bantuan sponsor');
        claim.type = 'button';
        claim.id = 'btn-sponsor-modal-claim';
        claim.disabled = true;
        claim.onclick = handleClaimSponsor;
        card.append(claim);
        panel.append(card);
        updateSponsorCountdown();
    }

    function openTutorialModal() {
        if (deferViewRead(openTutorialModal, ...arguments)) return;
        const panel = showFlow('Panduan Bermain & Bantuan');
        playUiEntrance(panel, 160, 0);
        panel.setAttribute('data-modal-id', 'tutorial-modal');
        flowText(panel, 'Edukasi Mekanisme', 'Pelajari mekanisme pasar modal 48×, aturan bursa, dan strategi pengembangan kekayaan.');

        const guides = [
            {
                title: '1. Dunia Otomatis 48x Tanpa Pause',
                desc: 'Waktu game berjalan terus menerus secara deterministik: 1 hari bursa game setara dengan 30 menit nyata. Tidak ada manipulasi waktu buatan, menjaga integritas simulasi bursa.'
            },
            {
                title: '2. Dua Pasar Bursa Utama (IDX & US)',
                desc: 'IDX dan US buka 24 jam setiap hari game; hari berganti pukul 00.00 WIB. IDX memakai 1 lot = 100 lembar, sedangkan US memakai 1 unit = 1 lembar dalam USD.'
            },
            {
                title: '3. Jenis Order & Eksekusi',
                desc: 'Gunakan Market Order untuk eksekusi instan pada kuotasi terbaik, Limit Order untuk menetapkan harga batas, serta Stop Loss dan Take Profit untuk manajemen risiko otomatis saat menyentuh trigger.'
            },
            {
                title: '4. Fasilitas Margin & Likuidasi',
                desc: 'Fasilitas margin memungkinkan peminjaman modal trading dengan bunga harian. Pertahankan rasio ekuitas di atas batas pemeliharaan (30%) untuk menghindari likuidasi paksa portofolio pada level 20%.'
            },
            {
                title: '5. Pemisahan Dana Kelolaan Klien',
                desc: 'Pada firma investasi, dana kelolaan klien (AUM) dikelola pada rekening terpisah 100% dari kekayaan pribadi manajer. Manajer memperoleh pendapatan dari management fee tahunan dan performance fee di atas High-Water Mark.'
            }
        ];

        guides.forEach(g => {
            const card = node('article', 'card');
            card.append(node('h3', 'card-title', g.title), node('p', '', g.desc));
            panel.append(card);
        });
    }

    function openClockSyncModal() {
        if (deferViewRead(openClockSyncModal, ...arguments)) return;
        const panel = showFlow('Sinkronisasi Jam Bursa Game');
        panel.setAttribute('data-modal-id', 'clock-sync-modal');
        flowText(panel, 'Waktu Dunia Terpadu', 'Jam bursa game diatur secara terpusat oleh engine Java dengan siklus 48× kecepatan waktu riil.');

        const card = node('section', 'card');
        card.append(node('h2', 'card-title', 'Status Jam Game Terkini'));

        const clock = latestSnapshot?.clock || {};
        const rate = clock.rate != null ? Number(clock.rate) : 48;
        flowText(card, 'Sesi Pasar Saat Ini', clock.sessionLabel || 'Sesi Game');
        flowText(card, 'Laju Waktu', `${rate}x kecepatan waktu nyata`);
        flowText(card, 'Status Perdagangan IDX', clock.isIdxTradingOpen ? 'Buka untuk Trading' : 'Tutup');
        flowText(card, 'Status Perdagangan US', clock.isUsTradingOpen ? 'Buka untuk Trading' : 'Tutup');
        flowText(card, 'Waktu Sinkronisasi Terakhir', new Date().toLocaleTimeString('id-ID'));
        panel.append(card);

        const actions = node('section', 'card');
        actions.append(node('h3', 'card-title', 'Tindakan Sinkronisasi'));
        const syncBtn = node('button', 'btn-primary', 'Sinkronkan Jam Sekarang');
        syncBtn.type = 'button';
        syncBtn.style.marginTop = '10px';
        syncBtn.onclick = () => {
            syncBtn.disabled = true;
            syncBtn.textContent = 'Menyinkronkan...';
            const syncOpId = 'SYNC-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
            requestClockSync(true, true)
                .then(() => {
                    showGameToast('success', 'Waktu Disinkronkan', 'Jam permainan telah diselaraskan dengan engine waktu game.', syncOpId + ':OK');
                    closeFlow();
                    loadRisetView();
                })
                .catch(err => {
                    syncBtn.disabled = false;
                    syncBtn.textContent = 'Sinkronkan Jam Sekarang';
                    showGameToast('info', 'Sinkronisasi Gagal', err.message, syncOpId + ':ERR');
                });
        };
        actions.append(syncBtn);
        panel.append(actions);
    }

    let refreshNotificationSettingsView = null;

    function openNotificationSettingsModal() {
        const panel = showFlow('Notifikasi game');
        playUiEntrance(panel, 160, 0);
        panel.dataset.modalId = 'notification-settings-modal';
        let settings;
        try { settings = bridgeResult('getNotificationSettings'); }
        catch (error) { flowText(panel, 'Pengaturan belum dapat dibuka', error.message); return; }
        if (!settings.supported) {
            emptyState(panel, 'Tersedia di aplikasi Android', 'Pengaturan izin dan jadwal notifikasi memakai layanan Android.');
            flowButton(panel, 'Kotak pesan', openNotificationHistoryModal);
            return;
        }
        panel.append(node('p', 'notification-note', 'Terima kabar penting saat Anda meninggalkan permainan.'));
        const permission = node('p'); permission.setAttribute('role', 'status');
        panel.append(permission);
        const enable = flowButton(panel, 'Aktifkan notifikasi', () => {
            if (settings.permissionGranted) {
                try { persist(settings.enabled ? {enabled:false} : {...readChoices(), enabled:true}); }
                catch (error) { feedback.textContent = error.message; }
                return;
            }
            const dialog = node('dialog', 'notification-permission-dialog');
            dialog.setAttribute('aria-labelledby', 'notification-permission-title');
            const title = node('h2', '', 'Izin notifikasi Android'); title.id = 'notification-permission-title';
            dialog.append(title, node('p', '', 'Android akan meminta izin agar Game Saham dapat menampilkan pemberitahuan. Jika ditolak, game tetap bisa dimainkan.'));
            const actions = node('div', 'notification-actions');
            const later = node('button', 'btn-secondary', 'Nanti'); later.onclick = () => dialog.close();
            const allow = node('button', 'btn-primary', 'Lanjutkan');
            allow.onclick = () => {
                try {
                    if (persist({...readChoices(), enabled:true})) bridgeResult('requestNotificationPermission');
                    dialog.close();
                }
                catch (error) { feedback.textContent = error.message; dialog.close(); }
            };
            actions.append(later, allow); dialog.append(actions); panel.append(dialog);
            dialog.addEventListener('close', () => { dialog.remove(); enable.focus(); }, {once:true});
            dialog.showModal();
        });
        enable.className = 'btn-primary';
        const choices = {};
        function toggle(key, title, detail) {
            const label = node('label', 'notification-setting-row');
            const text = node('span'); text.append(node('strong', '', title), node('small', '', detail));
            const input = node('input'); input.type = 'checkbox'; input.name = key; input.checked = settings[key] === true;
            choices[key] = input; label.append(text, input); panel.append(label); return input;
        }
        panel.append(node('h2', 'card-title', 'Yang ingin diterima'));
        toggle('obligations', 'Kewajiban penting', 'Margin call dan cicilan mendekati jatuh tempo.');
        toggle('orders', 'Hasil order', 'Order pemain terisi, dibatalkan, ditolak, atau kedaluwarsa.');
        toggle('investments', 'Investasi saya', 'IPO, aksi korporasi, deposito, dan reksa dana yang Anda ikuti.');
        panel.append(node('h2', 'card-title', 'Suara dan jam tenang'));
        toggle('sound', 'Bunyi notifikasi', 'Pengaturan suara Android tetap berlaku.');
        const quiet = toggle('quiet', 'Jam tenang', 'Notifikasi tetap muncul tanpa bunyi.');
        const times = node('div', 'notification-times');
        function timeInput(key, title) {
            const label = node('label', '', title); const input = node('input', 'input-field'); input.type = 'time';
            const minutes = settings[key]; input.value = String(Math.floor(minutes / 60)).padStart(2,'0') + ':' + String(minutes % 60).padStart(2,'0');
            choices[key] = input; label.append(input); times.append(label); return input;
        }
        const start = timeInput('quietStart', 'Mulai (WIB)'), end = timeInput('quietEnd', 'Selesai (WIB)');
        quiet.onchange = () => { start.disabled = end.disabled = !quiet.checked; }; quiet.onchange();
        panel.append(times, node('p', 'notification-note', 'Jam tenang memakai waktu nyata WIB. Waktu mulai dan selesai yang sama berarti senyap sepanjang hari. Pemberitahuan biasa digabung, paling sering satu ringkasan per 30 menit nyata. Kewajiban penting dapat muncul lebih cepat.'));
        const feedback = node('p'); feedback.setAttribute('role', 'status'); panel.append(feedback);
        function persist(patch) {
            try {
                const result = bridgeResult('updateNotificationSettings', JSON.stringify(patch));
                settings = result; feedback.textContent = 'Pilihan tersimpan.'; updateStatus();
                playUiAccent(feedback, settings.error ? '--warning' : '--positive');
                requestClockSync(!document.hidden).catch(() => {});
                return true;
            } catch (error) { feedback.textContent = error.message; return false; }
        }
        function readChoices() {
            const patch = {};
            for (const key of ['obligations','orders','investments','sound','quiet']) patch[key] = choices[key].checked;
            for (const key of ['quietStart','quietEnd']) {
                if (!/^\d{2}:\d{2}$/.test(choices[key].value)) {
                    if (patch.quiet) throw Error('Isi waktu mulai dan selesai.');
                    patch[key] = settings[key]; continue;
                }
                const [hour, minute] = choices[key].value.split(':').map(Number); patch[key] = hour * 60 + minute;
            }
            return patch;
        }
        flowButton(panel, 'Simpan pilihan', () => {
            try { persist(readChoices()); }
            catch (error) { feedback.textContent = error.message; }
        });
        flowButton(panel, 'Kotak pesan', openNotificationHistoryModal);
        flowButton(panel, 'Pengaturan izin Android', () => {
            try { bridgeResult('openNotificationPermissionSettings'); }
            catch (error) { feedback.textContent = error.message; }
        });
        panel.append(node('p', 'notification-note', 'Android dapat menunda pengiriman saat hemat baterai. Menghentikan paksa aplikasi menghentikan jadwal sampai game dibuka kembali.'));
        function updateStatus() {
            permission.textContent = !settings.enabled ? 'Belum diaktifkan' : settings.permissionGranted ? 'Aktif' : 'Izin Android belum diberikan';
            enable.textContent = settings.enabled && settings.permissionGranted ? 'Nonaktifkan notifikasi'
                    : settings.enabled ? 'Izinkan notifikasi Android' : 'Aktifkan notifikasi';
            if (settings.error) feedback.textContent = settings.error;
        }
        refreshNotificationSettingsView = () => {
            if (!panel.isConnected) return;
            try { settings = bridgeResult('getNotificationSettings'); updateStatus(); }
            catch (error) { feedback.textContent = error.message; }
        };
        updateStatus();
    }
    window.openNotificationSettingsModal = openNotificationSettingsModal;
    window.refreshGameNotificationSettings = () => refreshNotificationSettingsView?.();
    window.addEventListener('focus', window.refreshGameNotificationSettings);

    function openPendingNotificationDestination() {
        if (clockSyncRunning || clockSyncBlocked || !latestSnapshot || latestSnapshot.recoveryRequired) return;
        if (bridge.consumeNotificationDestination?.() === 'notifications') openNotificationHistoryModal();
    }
    window.openPendingNotificationDestination = openPendingNotificationDestination;

    function openNotificationHistoryModal() {
        const panel = showFlow('Kotak pesan');
        playUiEntrance(panel, 160, 0);
        panel.dataset.modalId = 'notification-history-modal';
        const renderEntries = (title, list, empty) => {
            const section = node('section'); section.append(node('h2', 'card-title', title));
            if (!list.length) section.append(node('p', 'notification-note', empty));
            list.slice().reverse().forEach(item => {
                const row = node('article', 'notification-history-item');
                row.append(node('strong', '', String(item.title || 'Pemberitahuan')), node('p', '', String(item.text || item.message || '')));
                const timestamp = Number(item.receivedAt || item.timestamp);
                if (Number.isFinite(timestamp) && timestamp > 0) row.append(node('small', 'notification-note', new Date(timestamp).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}) + ' WIB · waktu nyata'));
                if (item.instrumentId) flowButton(row, 'Buka detail hak emiten',
                    () => openIssuerRights(item.instrumentId, openNotificationHistoryModal, 'actions'));
                section.append(row);
            });
            panel.append(section);
        };
        try { renderEntries('Notifikasi game', bridgeResult('getNotificationHistory').entries || [], 'Belum ada notifikasi game.'); }
        catch (error) { flowText(panel, 'Riwayat belum dapat dibuka', error.message); }
        try { renderEntries('Pantauan emiten', bridgeResult('getIssuerWatch', null).events || [], 'Belum ada perubahan dari emiten yang dipantau.'); }
        catch (error) { flowText(panel, 'Pantauan emiten belum dapat dibuka', error.message); }
        renderEntries('Pesan sesi', getToastHistory(), 'Pesan yang muncul selama permainan akan tercatat di sini.');
    }
    window.openNotificationHistoryModal = openNotificationHistoryModal;

    let lastSavedTimeFormatted = null;

    function openSaveManagementModal() {
        if (deferViewRead(openSaveManagementModal, ...arguments)) return;
        const panel = showFlow('Penyimpanan Permainan & Backup');
        playUiEntrance(panel);
        panel.setAttribute('data-modal-id', 'save-management-modal');
        flowText(panel, 'Integritas Berkas Save', 'Sistem menggunakan mekanisme penyimpanan ganda (save utama dan backup otomatis) untuk mencegah kehilangan data.');

        let meta = null;
        if (bridge.getSaveMetadata) {
            try { meta = JSON.parse(bridge.getSaveMetadata()); } catch(ignored) {}
        }
        if (!meta && latestSnapshot?.saveMetadata) {
            meta = latestSnapshot.saveMetadata;
        }

        const card = node('section', 'card');
        card.append(node('h2', 'card-title', 'Status Berkas Penyimpanan'));
        flowText(card, 'Format Berkas', meta?.format || 'JSON Standar (Skema V2, UTF-8)');

        let lastSavedText = 'Belum tersedia';
        if (meta?.primaryLastModified) {
            lastSavedText = new Date(meta.primaryLastModified).toLocaleTimeString('id-ID');
        } else if (lastSavedTimeFormatted) {
            lastSavedText = lastSavedTimeFormatted;
        } else if (latestSnapshot?.savedTimestamp) {
            lastSavedText = new Date(latestSnapshot.savedTimestamp).toLocaleTimeString('id-ID');
        }
        flowText(card, 'Penyimpanan Terakhir', lastSavedText);
        flowText(card, 'Mekanisme Rotasi', 'Aktif (Rotasi Atomik)');
        flowText(card, 'Cadangan Otomatis (.bak)', meta?.backupStatusLabel || (meta?.backupFileExists ? 'Tersedia' : 'Belum tersedia'));
        panel.append(card);

        const actions = node('section', 'card');
        actions.append(node('h3', 'card-title', 'Tindakan Penyimpanan'));
        const saveBtn = node('button', 'btn-primary', 'Simpan Permainan Sekarang');
        saveBtn.type = 'button';
        saveBtn.style.marginTop = '10px';
        saveBtn.onclick = () => {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Menyimpan berkas...';
            try {
                if (!bridge.saveGame) throw new Error('Layanan penyimpanan belum tersedia.');
                const res = JSON.parse(bridge.saveGame());
                if (!res?.success) throw new Error(res?.message || 'Gagal menyimpan');
                lastSavedTimeFormatted = new Date().toLocaleTimeString('id-ID');
                showGameToast('success', 'Permainan Tersimpan!', 'Seluruh progres, saldo, dan posisi berhasil disimpan dengan aman.', 'SAVE_GAME_OK:' + Date.now());
                refreshSnapshot();
                playUiAccent(card);
                setTimeout(() => {
                    if (!panel.isConnected) return;
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Simpan Permainan Sekarang';
                    openSaveManagementModal();
                }, 800);
            } catch(e) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Simpan Permainan Sekarang';
                showGameToast('info', 'Penyimpanan Gagal', e.message, 'SAVE_GAME_FAIL:' + Date.now());
            }
        };
        actions.append(saveBtn);
        panel.append(actions);
    }

    function openNewGameConfirmationModal() {
        if (deferViewRead(openNewGameConfirmationModal, ...arguments)) return;
        const panel = showFlow('Mulai Karier Baru');
        playUiEntrance(panel, 160, 0);
        panel.setAttribute('data-modal-id', 'new-game-modal');

        // 1. Profil & Nama Trader
        const profCard = node('section', 'card');
        profCard.style.cssText = 'background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px; margin-bottom:12px;';
        profCard.innerHTML = `
            <span class="eyebrow" style="color:var(--gold);">1. IDENTITAS TRADER</span>
            <h3 style="font-size:1rem; color:#FFF; font-weight:700; margin:4px 0 8px;">Nama Karakter & Investor</h3>
        `;
        const nameInput = node('input', 'input-field');
        nameInput.type = 'text';
        nameInput.maxLength = 48;
        nameInput.placeholder = 'Ketik nama karakter Anda...';
        nameInput.value = (latestSnapshot?.playerProfile?.name) || 'Trader Nusantara';
        nameInput.style.cssText = 'width:100%; font-weight:700; margin-bottom:4px;';
        profCard.append(nameInput);
        panel.append(profCard);

        // 2. Pilihan Modal Awal (Start Capital)
        const capCard = node('section', 'card');
        capCard.style.cssText = 'background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px; margin-bottom:12px;';
        capCard.innerHTML = `
            <span class="eyebrow" style="color:var(--gold);">2. PILIHAN MODAL AWAL</span>
            <h3 style="font-size:1rem; color:#FFF; font-weight:700; margin:4px 0 8px;">Tentukan Modal & Tantangan</h3>
        `;
        
        const capitals = [
            { id: 10000000, label: '🎒 Mode Penantang (Hard)', amount: 'Rp 10.000.000', desc: 'Modal minim untuk pemain yang suka tantangan bertahan hidup dari nol.' },
            { id: 50000000, label: '💼 Mode Standar (Normal)', amount: 'Rp 50.000.000', desc: 'Modal seimbang untuk menyusun portofolio awal dan diversifikasi saham.' },
            { id: 250000000, label: '👑 Mode Taipan Warisan (Sultan)', amount: 'Rp 250.000.000', desc: 'Modal besar untuk langsung memborong saham blue chip dan ekspansi bisnis.' }
        ];

        let selectedCapital = 50000000;
        const capList = node('div');
        capList.style.cssText = 'display:flex; flex-direction:column; gap:8px; margin-bottom:8px;';

        const updateCapitalSelection = () => {
            capList.querySelectorAll('.cap-choice-card').forEach(c => {
                const isSel = Number(c.dataset.cap) === selectedCapital;
                c.style.borderColor = isSel ? 'var(--gold)' : 'var(--border)';
                c.style.background = isSel ? 'rgba(227,189,127,0.16)' : 'var(--surface-raised)';
            });
        };

        capitals.forEach(c => {
            const row = node('div', 'cap-choice-card');
            row.dataset.cap = c.id;
            row.style.cssText = 'border:1px solid var(--border); border-radius:10px; padding:10px 12px; cursor:pointer; background:var(--surface-raised); transition:all 0.15s ease;';
            row.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center;">
                    <strong style="font-size:0.86rem; color:var(--text);">${c.label}</strong>
                    <span class="m-tag pos" style="font-weight:700;">${c.amount}</span>
                </div>
                <small style="font-size:0.72rem; color:var(--text-secondary); display:block; margin-top:3px; line-height:1.35;">${c.desc}</small>
            `;
            row.onclick = () => {
                selectedCapital = c.id;
                updateCapitalSelection();
            };
            capList.append(row);
        });
        updateCapitalSelection();
        capCard.append(capList);
        panel.append(capCard);

        // 3. Konfirmasi Mulai Karier
        const actCard = node('section', 'card');
        actCard.style.cssText = 'background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:14px; margin-bottom:12px;';
        actCard.innerHTML = `
            <p style="font-size:0.74rem; color:var(--negative); line-height:1.4; margin-bottom:12px;">
                ⚠️ <b>Peringatan:</b> Memulai karier baru akan mereset portofolio saham, kepemilikan bisnis, dan level aktif saat ini dari awal.
            </p>
        `;
        const startBtn = node('button', 'btn-primary', 'Mulai Karier Sekarang ➔');
        startBtn.type = 'button';
        startBtn.style.cssText = 'width:100%; min-height:46px; font-weight:700; font-size:0.9rem;';
        startBtn.onclick = () => {
            const pName = nameInput.value.trim() || 'Trader Nusantara';
            if (pName.length > 48) {
                showGameToast('error', 'Nama Terlalu Panjang', 'Nama karakter maksimal 48 karakter.');
                return;
            }
            if (!confirm(`Mulai karier baru dengan nama "${pName}" dan modal awal Rp ${selectedCapital.toLocaleString('id-ID')}?`)) return;
            startBtn.disabled = true;
            startBtn.textContent = 'Menyiapkan permainan baru...';
            try {
                const req = JSON.stringify({
                    mode: 'INTERNAL_MARKET',
                    initialCapital: selectedCapital,
                    playerName: pName
                });
                const res = JSON.parse(bridge.startNewGame ? bridge.startNewGame(req) : '{"success":false,"message":"Layanan permainan baru belum tersedia"}');
                if (!res.success) throw new Error(res.message);
                showGameToast('success', 'Karier Baru Dimulai!', `Selamat datang ${pName}, modal awal telah siap.`);
                refreshSnapshot();
                setTimeout(() => {
                    closeFlow();
                    switchTab('beranda');
                }, 1000);
            } catch (err) {
                startBtn.disabled = false;
                startBtn.textContent = 'Mulai Karier Sekarang ➔';
                showGameToast('info', 'Gagal Memulai Baru', err.message);
            }
        };
        actCard.append(startBtn);
        panel.append(actCard);
    }

    function openResearchNewsFeedModal() {
        if (deferViewRead(openResearchNewsFeedModal, ...arguments)) return;
        const panel = showFlow('Berita Pasar & Riset Terkini');
        playUiEntrance(panel, 160, 0);
        panel.setAttribute('data-modal-id', 'research-news-feed-modal');
        try { readEarnings(); } catch (error) { /* The regular Warta feed remains available. */ }
        flowText(panel, 'Warta Ekonomi Simulasi', 'Catatan peristiwa dan rilis data bursa yang telah terbit resmi pada waktu permainan.');

        if (!bridge.getResearchFeed) {
            flowText(panel, 'Berita', 'Feed berita belum dapat dimuat.');
            return;
        }

        try {
            const feed = JSON.parse(bridge.getResearchFeed());
            const news = feed.news || [];
            if (!news.length) {
                const empty = node('div', 'empty-state');
                empty.append(node('strong', '', 'Belum ada berita terbit'), node('p', '', 'Berita ekonomi makro dan emiten akan diterbitkan seiring berjalannya waktu game.'));
                panel.append(empty);
            } else {
                news.forEach(n => {
                    if (n.releaseId) { earningsNewsCard(panel, n); return; }
                    const card = node('article', 'card news-card');
                    const topRow = node('div', 'section-heading');
                    topRow.style.margin = '0 0 6px 0';
                    topRow.append(
                        node('span', 'eyebrow', `${n.categoryLabel || 'Bursa'}${n.relatedTicker ? ' · ' + n.relatedTicker : ''}`),
                        node('span', 'change-pill', n.publishedAt == null ? 'Waktu belum tersedia' : new Date(n.publishedAt).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}))
                    );
                    const h3 = node('h3', '', n.headline);
                    h3.style.margin = '4px 0 8px';
                    const impactRow = node('div', 'flex-row');
                    const impactBadge = node('span', 'change-pill', `${n.affectedSector || n.categoryLabel || 'Sektor'} · Perkiraan dampak: ${n.direction || 'netral'}${n.estimatedRange ? ' · ' + n.estimatedRange : ''}`);
                    impactRow.append(impactBadge, newsEffectNode(n, 'change-pill'));
                    const copy = node('div', 'warta-copy');
                    copy.append(topRow, h3, impactRow);
                    const layout = node('div', 'warta-compact');
                    layout.append(newsThumbnail(n), copy);
                    card.append(layout);

                    const btn = flowButton(card, 'Baca catatan lengkap', () => openNewsDetail(n, () => openResearchNewsFeedModal()));
                    btn.className = 'text-button';
                    panel.append(card);
                });
            }
        } catch(e) {
            flowText(panel, 'Gagal memuat berita', e.message);
        }
    }

    let flowPanel = null;
    let activeRequestId = null;
    let orderDraft = null;
    let orderPreview = null;
    const EARNINGS_ISSUER = 'IDX:BBCA';
    const earningsNumber = new Intl.NumberFormat('id-ID');
    const earningsDate = new Intl.DateTimeFormat('id-ID', {
        day:'numeric', month:'short', year:'numeric', timeZone:'Asia/Jakarta'
    });
    const earningsTime = new Intl.DateTimeFormat('id-ID', {
        hour:'2-digit', minute:'2-digit', hourCycle:'h23', timeZone:'Asia/Jakarta'
    });

    let nextEarnings = null;
    function readEarnings(releaseId = null) {
        if (typeof bridge.getIssuerEarningsRelease !== 'function') return {success:false, code:'NOT_FOUND'};
        const result = JSON.parse(bridge.getIssuerEarningsRelease(EARNINGS_ISSUER, releaseId));
        if (result.state === 'SCHEDULED') nextEarnings = {at:result.releaseAt, runId:result.runId};
        return result;
    }

    function updateEarningsAtBoundary(snapshot) {
        if (!nextEarnings || snapshot?.recoveryRequired || snapshot?.financialWritesBlocked) return;
        if (nextEarnings.runId !== snapshot?.runId) { nextEarnings = null; return; }
        if (Number(snapshot?.clock?.timestamp) < nextEarnings.at) return;
        const detail = readEarnings();
        if (detail.state !== 'PUBLISHED') return;
        nextEarnings = null;
        if (flowPanel?.classList.contains('earn-report')) flowPanel.earningsRefresh();
        else if (flowPanel?.dataset.modalId === 'research-news-feed-modal') {
            const layer = flowPanel.closest('.flow-page');
            const scroll = layer.scrollTop;
            openResearchNewsFeedModal();
            requestAnimationFrame(() => { if (earningsScroll()) earningsScroll().scrollTop = scroll; });
        } else if (!flowPanel && currentTab === 'keuangan' && currentKeuanganSubtab === 'kalender' && !nativeCalendarVisible) {
            const scroll = earningsScroll()?.scrollTop || 0;
            calendarAgendaCache = null;
            loadKeuanganView('kalender', true);
            requestAnimationFrame(() => { if (earningsScroll()) earningsScroll().scrollTop = scroll; });
        }
        document.querySelectorAll('[data-earn-entry]').forEach(entry => entry.earningsRefresh());
    }

    function earningsWhen(timestamp) {
        return earningsDate.format(timestamp) + ', ' + earningsTime.format(timestamp).replace(':', '.') + ' WIB';
    }

    function earningsDecimal(raw) {
        const parts = typeof raw === 'string' && /^(-?)([0-9]+)(?:\.([0-9]+))?$/.exec(raw);
        if (!parts) return null;
        const whole = BigInt(parts[2]);
        const fraction = (parts[3] || '').replace(/0+$/, '');
        return { whole, fraction, negative: parts[1] === '-' && (whole !== 0n || fraction !== '') };
    }

    function earningsRupiah(raw, short = false) {
        const value = earningsDecimal(raw);
        if (!value) return 'Belum tersedia';
        const {whole, fraction, negative} = value;
        const prefix = negative ? '−Rp' : 'Rp';
        if (short && whole >= 1_000_000n) {
            const [scale, unit] = whole >= 1_000_000_000_000n ? [1_000_000_000_000n, 'triliun']
                : whole >= 1_000_000_000n ? [1_000_000_000n, 'miliar'] : [1_000_000n, 'juta'];
            const tenth = scale / 10n;
            const tenths = (whole + tenth / 2n) / tenth;
            return prefix + earningsNumber.format(tenths / 10n) + (tenths % 10n ? ',' + tenths % 10n : '') + ' ' + unit;
        }
        return prefix + earningsNumber.format(whole) + (fraction ? ',' + fraction.padEnd(2, '0') : '');
    }

    function earningsNumberNode(tag, text) {
        const element = node(tag, '');
        const groups = text.split('.');
        element.append(groups[0]);
        for (const group of groups.slice(1)) element.append('.', node('wbr', ''), group);
        return element;
    }

    function earningsPct(value) {
        return earningsDecimal(value) ? value.replace('.', ',') + '%' : 'Belum tersedia';
    }

    function earningsDelta(value, unit) {
        if (!earningsDecimal(value)) return null;
        const sign = Math.sign(Number(value));
        const text = String(value).replace(/^-/, '').replace('.', ',');
        return node('span', 'earn-delta ' + (sign < 0 ? 'down' : sign > 0 ? 'up' : ''),
            (sign < 0 ? 'Turun ' : sign > 0 ? 'Naik ' : 'Tetap ') + text + unit);
    }

    function earningsAction(parent, label, action) {
        const button = flowButton(parent, label, action);
        button.classList.add('earn-action');
        button.type = 'button';
        return button;
    }

    function earningsScroll() {
        return document.querySelector('.flow-page') || document.querySelector('.app-scroll');
    }

    function earningsSelectCalendarDay(selectedDate, now) {
        const day = value => new Date(value + 'T00:00:00Z').getTime();
        currentKalenderDayOffset = Math.max(-1, Math.min(4, (day(selectedDate) - day(gameDateKey(now))) / 86400000));
    }

    function earningsReturnCalendar(selectedDate) {
        try { earningsSelectCalendarDay(selectedDate, bridgeResult('getCalendarAgenda').timestamp); }
        catch (error) { console.warn('Waktu kalender belum dapat dimuat.', error); }
        calendarAgendaCache = null;
        loadKeuanganView('kalender', true);
    }

    function earningsRestore(reopen, selector, y) {
        reopen();
        function restore(remaining) {
            const source = document.querySelector(selector);
            if (!source && remaining > 0) {
                requestAnimationFrame(() => restore(remaining - 1));
                return;
            }
            const scroller = earningsScroll();
            if (scroller) scroller.scrollTop = y;
            source?.focus({preventScroll:true});
        }
        requestAnimationFrame(() => restore(90));
    }

    function earningsEntry(parent, origin, reopen) {
        const section = node('section', 'earn-entry');
        section.dataset.earnEntry = origin;
        parent.append(section);
        section.earningsRefresh = () => {
            let data;
            const key = 'earn-' + origin + '-entry';
            const keepFocus = document.activeElement?.id === key;
            section.replaceChildren();
            const title = node('h3', '', origin === 'market' ? 'Laporan kuartal' : 'Laporan emiten');
            section.append(title);
            try {
                data = readEarnings();
                if (data.code === 'NOT_FOUND') { section.remove(); return; }
                if (!data.success) throw Error('Laporan belum dapat dimuat.');
            }
            catch (error) {
                section.append(node('p', '', 'Laporan belum dapat dimuat.'));
                earningsAction(section, 'Coba lagi', section.earningsRefresh).id = key;
                return;
            }
            const ready = data.state === 'PUBLISHED';
            section.dataset.releaseId = data.releaseId;
            section.append(node('p', '', ready ? 'Laporan ' + data.period + ' terbit'
                : 'Terjadwal · ' + earningsWhen(data.releaseAt) + ' · waktu game'));
            earningsAction(section, ready ? 'Baca laporan' : 'Lihat jadwal',
                () => earningsOpen(data.releaseId, origin, reopen, section.querySelector('button'))).id = key;
            if (keepFocus) section.querySelector('button').focus({preventScroll:true});
            if (ready && origin === 'market') section.append(node('small', '', 'Riwayat · ' + data.period));
        };
        section.earningsRefresh();
    }

    function earningsNewsCard(panel, news) {
        const card = node('article', 'card news-card earn-news');
        card.dataset.earnArticle = news.id;
        card.dataset.releaseId = news.releaseId;
        card.append(node('small', '', 'Simulasi game · ' + earningsWhen(news.publishedAt)),
            node('h3', '', news.headline), node('p', '', news.content));
        const button = earningsAction(card, 'Buka artikel BBCA', () => earningsOpenArticle(news, openResearchNewsFeedModal));
        button.id = 'earn-earnings-news';
        panel.append(card);
    }

    function earningsOpenArticle(news, reopen, wartaReturn = null) {
        const position = earningsScroll()?.scrollTop || 0;
        const previous = wartaReturn || (() =>
            earningsRestore(reopen || openResearchNewsFeedModal, '#earn-earnings-news', position));
        const panel = showFlow('Warta · BBCA');
        panel.classList.add('earn-screen');
        panel.dataset.earnArticleView = news.id;
        panel.returnTo = previous;
        let summary;
        try { summary = readEarnings(news.releaseId); } catch (error) { summary = null; }
        if (!panel.isConnected) return;
        if (!summary || summary.state !== 'PUBLISHED') {
            panel.append(node('p', '', 'Artikel ini belum terbit.'));
            return;
        }
        panel.append(node('small', '', 'Simulasi game · ' + earningsWhen(news.publishedAt)),
            node('h2', '', news.headline), node('p', '', news.content));
        const button = earningsAction(panel, 'Baca laporan', () =>
            earningsOpen(news.releaseId, 'news', () => earningsOpenArticle(news, reopen, previous), button));
        button.id = 'earn-news-report';
    }

    function earningsOpen(releaseId, origin, reopen, trigger) {
        const y = earningsScroll()?.scrollTop || 0;
        if (trigger && !trigger.id) trigger.id = 'earn-calendar-report';
        const selector = origin === 'calendar' ? '[data-event-id="' + releaseId + '-CAL"] button' : trigger ? '#' + trigger.id : null;
        const panel = showFlow('Laporan emiten');
        panel.classList.add('earn-screen', 'earn-report');
        panel.dataset.earnOrigin = origin;
        panel.dataset.releaseId = releaseId;
        panel.returnTo = selector ? () => earningsRestore(reopen, selector, y) : reopen;
        const identity = node('div', 'earn-identity');
        const period = node('h2', '', 'BBCA');
        identity.append(createIssuerLogo({id:EARNINGS_ISSUER}), period, node('small', '', 'Simulasi game'));
        const content = node('div', 'earn-body');
        panel.append(identity, content);
        const notice = node('p', 'sr-only');
        notice.setAttribute('role', 'status');
        panel.append(notice);
        let last = null;
        let revision = 0;
        panel.earningsRefresh = async () => {
            const request = ++revision;
            if (!last) {
                const loading = node('p', '', 'Memuat laporan…');
                loading.setAttribute('role', 'status');
                content.replaceChildren(loading);
            }
            let data;
            try {
                if (clockSyncRunning) await clockSyncPromise;
                else await new Promise(resolve => setTimeout(resolve, 0));
                if (!panel.isConnected) return;
                data = readEarnings(releaseId);
            }
            catch (error) { data = {success:false}; }
            if (!panel.isConnected || request !== revision) return;
            if (!data.success) {
                const missing = data.code === 'NOT_FOUND';
                const error = node('div', 'earn-error');
                error.append(node('p', '', missing ? 'Laporan ini tidak tersedia.' : 'Laporan belum dapat dimuat.'));
                if (!missing) earningsAction(error, 'Coba lagi', () => panel.earningsRefresh());
                if (last) {
                    content.querySelector('.earn-error')?.remove();
                    content.prepend(error);
                } else content.replaceChildren(error);
                error.querySelector('button')?.focus({preventScroll:true});
                return;
            }
            const announced = last?.state === 'SCHEDULED' && data.state === 'PUBLISHED';
            const scroller = earningsScroll();
            const scroll = scroller?.scrollTop || 0;
            const expanded = content.querySelector('.earn-full')?.open;
            last = data;
            period.textContent = 'BBCA · ' + data.period;
            panel.dataset.earnState = data.state;
            earningsRenderReport(content, data);
            if (expanded && content.querySelector('.earn-full')) content.querySelector('.earn-full').open = true;
            if (scroller) scroller.scrollTop = scroll;
            if (announced) notice.textContent = 'Laporan BBCA sudah terbit';
        };
        panel.earningsRefresh();
    }

    function earningsRenderReport(content, data) {
        const ready = data.state === 'PUBLISHED';
        const state = node('div', 'earn-state');
        if (!ready) state.append(node('span', 'change-pill', 'Terjadwal'));
        state.append(node('strong', '', 'Terbit ' + earningsWhen(data.releaseAt)));
        if (!ready) state.append(node('small', '', 'Waktu game'));
        content.replaceChildren(state);
        const period = values => values && {
            ...values, marginPct: earningsDecimal(values.revenueRaw) && earningsDecimal(values.netProfitRaw)
                ? values.marginPct : null
        };
        const comparison = period(data.comparison);
        const actual = period(data.actual);
        const fields = [['revenueRaw', 'Pendapatan'], ['netProfitRaw', 'Laba bersih'], ['marginPct', 'Margin laba bersih']];
        const metrics = node('section', 'earn-metrics');
        const change = data.change || {};
        const comparable = field => earningsDecimal(actual?.[field]) && earningsDecimal(comparison?.[field]);
        const contrasts = comparable('revenueRaw') && comparable('marginPct')
            && earningsDecimal(change.revenuePct) && earningsDecimal(change.marginPoints)
            && Number(change.revenuePct) > 0 && Number(change.marginPoints) < 0;
        const title = node('h3', '', !ready ? 'Kuartal sebelumnya · ' + data.comparisonPeriod
            : contrasts ? 'Pendapatan naik, margin turun' : 'Hasil kuartal · ' + data.period);
        if (!ready || !comparison) metrics.append(title);
        if (!comparison) metrics.append(node('p', 'earn-missing', 'Data kuartal pembanding belum tersedia.'));
        if (ready || comparison) {
            if (ready && comparison) {
                const summary = node('div', 'earn-highlights');
                summary.append(
                    earningsHighlight('Pendapatan', earningsRupiah(actual?.revenueRaw, true)),
                    earningsHighlight('Margin laba bersih', earningsPct(actual?.marginPct))
                );
                metrics.append(summary,title);
            }
            for (const [field, label] of fields) {
                const percent = field === 'marginPct';
                const format = value => percent ? earningsPct(value) : earningsRupiah(value, true);
                const row = node('div', 'earn-metric');
                row.dataset.earnMetric = field;
                row.append(node('span', '', label), earningsNumberNode('strong', format((ready ? actual : comparison)?.[field])));
                if (ready && comparison) {
                    row.append(earningsNumberNode('small', 'Sebelumnya ' + format(comparison[field])));
                    const key = {revenueRaw:'revenuePct', netProfitRaw:'netProfitPct', marginPct:'marginPoints'}[field];
                    const available = comparable(field);
                    const delta = available && earningsDelta(change[key], percent ? ' poin persentase' : '%');
                    const difference = field === 'netProfitRaw' && earningsDecimal(change.netProfitDeltaRaw);
                    if (delta) row.append(delta);
                    else if (available && difference) {
                        const old = earningsDecimal(comparison.netProfitRaw).negative;
                        const current = earningsDecimal(actual.netProfitRaw).negative;
                        const context = old && !current ? 'Dari rugi ke laba'
                            : !old && current ? 'Dari laba ke rugi' : 'Selisih laba/rugi';
                        row.append(earningsNumberNode('small', context + ' · ' + earningsRupiah(change.netProfitDeltaRaw)));
                    } else row.append(node('small', '', !available || change[key] != null
                        || (field === 'netProfitRaw' && change.netProfitDeltaRaw != null)
                        ? 'Belum tersedia' : 'Belum dapat dibandingkan'));
                }
                metrics.append(row);
            }
            const full = node('details', 'earn-full');
            full.append(node('summary', '', 'Rincian nominal rupiah'));
            for (const [label, values] of [[data.period, actual], [data.comparisonPeriod, comparison]]) {
                if (!values) continue;
                full.append(node('h4', '', label));
                for (const [field, name] of fields.slice(0, 2)) {
                    const group = node('div', 'earn-metric');
                    const formatted = earningsRupiah(values[field]);
                    const amount = earningsNumberNode('strong', formatted);
                    amount.title = formatted;
                    group.append(node('span', '', name), amount);
                    full.append(group);
                }
            }
            metrics.append(full);
        }
        if (ready && contrasts && comparable('netProfitRaw') && earningsDecimal(change.netProfitPct)
                && Number(change.netProfitPct) > 0) metrics.append(node('p', 'earn-explain',
            'Laba bersih naik lebih lambat daripada pendapatan. Karena itu, bagian pendapatan yang menjadi laba turun.'));
        content.append(metrics);
    }

    function earningsHighlight(label, value) {
        const group = node('div');
        group.append(node('span', '', label), earningsNumberNode('strong', value));
        return group;
    }


    function showFlow(title, isolated = false) {
        stopUiMotion();
        flowPanel?.disposeChart?.();
        if (!flowPanel) flowOpener = document.activeElement;
        else document.querySelectorAll('.flow-page').forEach(fp => fp.remove());
        const layer = node('section', 'flow-page' + (isolated ? ' isolated' : ''));
        layer.setAttribute('aria-label', title);
        const content = node('div', 'flow-content');
        const header = node('header','flow-header');
        const back = node('button','back-button','Kembali'); back.setAttribute('aria-label','Kembali'); back.onclick = () => closeFlow();
        const heading = node('h1','', title); heading.tabIndex = -1;
        header.append(back,heading); content.append(header);
        layer.append(content); document.body.append(layer); flowPanel = content;
        flowPanel.setAttribute('aria-label',title);
        document.querySelectorAll('body > :not(.flow-page):not(script):not(#toast-container)').forEach(el => el.inert = isolated || !el.matches('.bottom-nav'));
        layer.addEventListener('scroll', onScrollActivity, { passive: true });
        heading.focus(); return content;
    }
    function closeFlow(recovered = false, restoreRoute = true) {
        if (!flowPanel && !document.querySelector('.flow-page')) return false;
        if (flowPanel && flowPanel.getAttribute('aria-label') === 'Pemulihan save diperlukan' && recovered !== true) return true;
        stopUiMotion();
        if (flowPanel?.exitChartFullscreen?.()) return true;
        flowPanel?.disposeChart?.();
        activeDetailStock = null;
        activeReceiptRequestId = null;
        activeDetailPositionInstrumentId = null;
        const returnTo = flowPanel?.returnTo;
        const newsReturn = flowPanel?.newsReturn;
        document.querySelectorAll('.flow-page').forEach(fp => {
            fp.removeEventListener('scroll', onScrollActivity);
            fp.remove();
        });
        flowPanel = null;
        if (restoreRoute && newsReturn) { newsReturn(); return true; }
        document.querySelectorAll('body > :not(script)').forEach(el => el.inert = false);
        if (restoreRoute && returnTo) returnTo();
        else if (flowOpener && flowOpener.isConnected) flowOpener.focus({preventScroll:true});
        showHomeLevelCelebration();
        return true;
    }
    function showPromptModal(title, message, defaultValue, onConfirm) {
        const panel = showFlow(title, true);
        flowText(panel, 'Petunjuk', message);
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'input-field';
        input.value = defaultValue;
        input.id = 'prompt-modal-input';
        input.setAttribute('aria-label', title || 'Nominal input');
        input.style.margin = '12px 0';
        input.setAttribute('inputmode', 'numeric');
        const errorMsg = document.createElement('p');
        errorMsg.style.cssText = 'color:var(--negative); font-size:0.8rem; margin:4px 0 10px; display:none;';
        panel.appendChild(input);
        panel.appendChild(errorMsg);
        flowButton(panel, 'Lanjutkan Transaksi', () => {
            const val = input.value.trim();
            const num = Number(val);
            if (!val || !Number.isFinite(num) || num <= 0) {
                errorMsg.textContent = 'Masukkan nominal angka positif yang sah.';
                errorMsg.style.display = 'block';
                input.focus();
                return;
            }
            closeFlow();
            onConfirm(val);
        });
    }
    function showConfirmModal(title, message, onConfirm) {
        const panel = showFlow(title, true);
        flowText(panel, 'Konfirmasi', message);
        flowButton(panel, 'Ya, Lanjutkan', () => {
            closeFlow();
            onConfirm();
        });
    }
    function flowText(panel, label, value) {
        const isIntro = /^(Petunjuk|Informasi|Keterangan|Penjelasan|Edukasi Mekanisme|Waktu Dunia Terpadu|Identitas & Rekam Jejak|Ketentuan Pembiayaan)$/i.test(label);
        if (isIntro) {
            const p = node('p', 'flow-intro', value == null ? '' : String(value));
            p.style.cssText = 'font-size:0.84rem; color:var(--text-secondary); line-height:1.45; margin:4px 0 12px; font-weight:normal;';
            panel.append(p);
            return p;
        }
        const row = node('div','data-row'); const text = value == null ? 'Belum tersedia' : String(value).replaceAll('\u2014', ' · ');
        if (text.length > 100) row.classList.add('long');
        row.append(node('span','',label),node('strong','',text)); panel.append(row); return row;
    }
    function applyCareerGate(button, feature) {
        const access = latestSnapshot && latestSnapshot.featureAccess && latestSnapshot.featureAccess[feature];
        if (!access || !access.unlocked) {
            button.disabled = true;
            button.textContent += access ? ` · ${access.requiredTitle}` : ' · syarat karier belum tersedia';
        }
    }
    function flowButton(panel, label, action, feature) {
        const button = document.createElement('button'); button.className = 'action-link';
        button.textContent = label; button.onclick = action;
        if (/^(Kirim|Konfirmasi|Klaim|Simpan permainan|Mulai \/|Mulai perjalanan)/.test(label)) button.className = 'btn-primary';
        if (feature) applyCareerGate(button, feature);
        if (button.className === 'action-link') { const arrow = node('span','','›'); arrow.setAttribute('aria-hidden','true'); button.append(arrow); }
        panel.append(button); return button;
    }
    function fitChartBars(bars, plotWidth) {
        const capacity = Math.max(1, Math.floor(Math.max(1, plotWidth) / 7));
        const stride = Math.ceil(bars.length / capacity);
        if (stride <= 1) return bars;
        const result = [];
        for (let i = 0; i < bars.length; i += stride) {
            const group = bars.slice(i, i + stride), first = group[0], last = group[group.length - 1];
            result.push({ ...last, open: first.open,
                high: Math.max(...group.map(bar => Number(bar.high))),
                low: Math.min(...group.map(bar => Number(bar.low))),
                volume: group.reduce((sum, bar) => sum + Number(bar.volume || 0), 0),
                time: first.time === last.time ? last.time : first.time + ' – ' + last.time,
                partial: group.some(bar => bar.partial) });
        }
        return result;
    }

    function mountInstrumentChart(wrapper, panel, stock) {
        let range = 'R1D', type = 'candle', mode = 'read', bars = [], shown = [];
        let count = Infinity, endTime = null, selectedTime = null, expanded = false, disposed = false;
        let previousWidth = 0, drag = null, pinch = null, inertStates = [];
        const pointers = new Map(), buttons = [];
        const ranges = node('div', 'timeframe-buttons');
        const tools = node('div', 'chart-tools chart-primary-tools');
        const more = node('details', 'chart-more');
        more.append(node('summary', '', 'Lainnya'));
        const extraTools = node('div', 'chart-tools');
        more.append(extraTools);
        const readout = node('output', 'chart-readout');
        const plot = node('div', 'chart-plot');
        const times = node('div', 'chart-times');
        const details = node('details', 'chart-details');
        details.append(node('summary', '', 'Detail candle'));
        const detailText = node('p'); details.append(detailText);
        const status = node('p', 'muted chart-status');
        wrapper.append(ranges, tools, readout, plot, times, details, status);
        plot.tabIndex = 0;
        plot.setAttribute('role', 'slider');
        plot.setAttribute('aria-label', 'Waktu candle; gunakan tombol panah untuk membaca harga');
        plot.setAttribute('aria-valuemin', '0');
        function button(parent, label, action, pressed) {
            const el = node('button', 'btn-secondary', label); el.type = 'button';
            el.onclick = action; parent.append(el);
            if (pressed) buttons.push([el, pressed]);
            return el;
        }
        [['R6H', '6 jam'], ['R1D', '1 hari'], ['R7D', '7 hari'], ['R30D', '30 hari']].forEach(([id, label]) =>
            button(ranges, label, () => { range = id; count = Infinity; endTime = selectedTime = null; refresh(); }, () => range === id));
        const typeButton = button(tools, 'Candle ⇄', () => {
            type = type === 'candle' ? 'line' : 'candle';
            typeButton.textContent = type === 'candle' ? 'Candle ⇄' : 'Garis ⇄';
            render();
        });
        typeButton.setAttribute('aria-label', 'Ganti jenis grafik Candle atau Garis');
        button(extraTools, 'Baca harga', () => { mode = 'read'; render(); }, () => mode === 'read');
        button(extraTools, 'Geser histori', () => { mode = 'pan'; render(); }, () => mode === 'pan');
        button(extraTools, '− Zoom', () => zoom(1.5));
        button(extraTools, '+ Zoom', () => zoom(1 / 1.5));
        button(extraTools, 'Terkini', () => { endTime = selectedTime = null; render(); });
        const fullButton = button(tools, 'Layar penuh', () => setExpanded(!expanded));
        tools.append(more);
        function setExpanded(value) {
            expanded = value;
            wrapper.classList.toggle('chart-expanded', value);
            fullButton.textContent = value ? 'Tutup' : 'Layar penuh';
            fullButton.setAttribute('aria-label', value ? 'Tutup layar penuh' : 'Layar penuh');
            fullButton.setAttribute('aria-expanded', String(value));
            if (value) {
                const others = [...panel.children, ...document.querySelectorAll('body > :not(.flow-page):not(script):not(#toast-container)')];
                inertStates = others.filter(el => el !== wrapper).map(el => [el, el.inert]);
                inertStates.forEach(([el]) => { el.inert = true; });
            } else { inertStates.forEach(([el, previous]) => { el.inert = previous; }); inertStates = []; }
            render(); fullButton.focus();
        }
        panel.exitChartFullscreen = () => { if (!expanded) return false; setExpanded(false); return true; };
        function endIndex() {
            if (endTime == null) return bars.length - 1;
            const index = bars.findIndex(bar => Number(bar.timestamp) >= endTime);
            return index < 0 ? bars.length - 1 : index;
        }
        function zoom(factor) {
            if (!bars.length) return;
            const end = endIndex();
            const size = Math.min(bars.length, Number.isFinite(count) ? count : bars.length);
            const next = Math.max(Math.min(5, bars.length), Math.min(bars.length, Math.round(size * factor)));
            const anchor = selectedTime == null ? end : Math.max(0, bars.findIndex(bar => Number(bar.timestamp) >= selectedTime));
            const nextEnd = Math.min(bars.length - 1, Math.max(next - 1, anchor + Math.round((end - anchor) * next / size)));
            count = next; endTime = nextEnd === bars.length - 1 ? null : Number(bars[nextEnd].timestamp); render();
        }
        function selectAt(clientX) {
            if (!shown.length) return;
            const rect = plot.getBoundingClientRect();
            const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width - 64)));
            selectedTime = Number(shown[Math.min(shown.length - 1, Math.floor(fraction * shown.length))].timestamp);
            render();
        }
        function render() {
            if (disposed) return;
            buttons.forEach(([el, pressed]) => el.setAttribute('aria-pressed', String(pressed())));
            const end = endIndex(), start = Math.max(0, end - (Number.isFinite(count) ? count : bars.length) + 1);
            const width = Math.max(180, plot.clientWidth || wrapper.clientWidth || 300), priceWidth = width - 64;
            shown = fitChartBars(bars.slice(start, end + 1), priceWidth);
            if (!shown.length) {
                plot.replaceChildren(); times.replaceChildren(); readout.textContent = 'Belum ada transaksi';
                detailText.textContent = ''; details.hidden = true; plot.setAttribute('aria-disabled', 'true'); return;
            }
            details.hidden = false; plot.removeAttribute('aria-disabled');
            if (selectedTime != null) selectedTime = Math.max(Number(bars[start].timestamp), Math.min(Number(bars[end].timestamp), selectedTime));
            let selected = selectedTime == null ? shown.length - 1 : shown.findIndex(bar => Number(bar.timestamp) >= selectedTime);
            if (selected < 0) selected = shown.length - 1;
            const bar = (selectedTime == null ? null : bars.find(b => Number(b.timestamp) === selectedTime)) || shown[selected];
            const format = value => Number(value).toLocaleString('id-ID', { maximumFractionDigits: stock.exchange === 'US' ? 2 : 0 });
            readout.textContent = bar.time + ' · ' + (stock.exchange === 'US' ? '$ ' : 'Rp ') + format(bar.close);
            detailText.textContent = `O ${format(bar.open)} · H ${format(bar.high)} · L ${format(bar.low)} · C ${format(bar.close)} · Vol ${Number(bar.volume).toLocaleString('id-ID')} saham${bar.partial ? ' · belum selesai' : ''}`;
            plot.setAttribute('aria-valuemax', String(shown.length - 1));
            plot.setAttribute('aria-valuenow', String(selected)); plot.setAttribute('aria-valuetext', readout.textContent);
            const low = Math.min(...shown.map(b => Number(b.low))), high = Math.max(...shown.map(b => Number(b.high)));
            const pad = Math.max((high - low) * .08, Math.abs(high) * .001, .01), min = low - pad, max = high + pad;
            const y = value => 12 + (max - Number(value)) / (max - min) * 182;
            const step = priceWidth / shown.length, x = i => (i + .5) * step;
            const up = 'var(--positive)', down = 'var(--negative)', maxVolume = Math.max(1, ...shown.map(b => Number(b.volume || 0)));
            let content = '';
            [max, (max + min) / 2, min].forEach(price => {
                content += `<path d="M0 ${y(price)}H${priceWidth}" stroke="var(--border)" stroke-dasharray="3 5"/><text x="${priceWidth + 6}" y="${y(price) + 4}" fill="var(--text-secondary)" font-size="10">${format(price)}</text>`;
            });
            shown.forEach((b, i) => {
                const color = Number(b.close) >= Number(b.open) ? up : down;
                const body = Math.max(1, Math.min(10, step * .65));
                if (type === 'candle') content += `<path d="M${x(i)} ${y(b.high)}V${y(b.low)}" stroke="${color}"/><rect x="${x(i) - body / 2}" y="${Math.min(y(b.open), y(b.close))}" width="${body}" height="${Math.max(1, Math.abs(y(b.open) - y(b.close)))}" fill="${color}"/>`;
                const volumeHeight = Number(b.volume || 0) / maxVolume * 32;
                content += `<rect x="${i * step + step * .2}" y="${240 - volumeHeight}" width="${step * .6}" height="${volumeHeight}" fill="${color}" opacity=".4"/>`;
            });
            if (type === 'line') content += `<path d="${shown.map((b, i) => `${i ? 'L' : 'M'}${x(i)} ${y(b.close)}`).join(' ')}" stroke="${Number(shown.at(-1).close) >= Number(shown[0].open) ? up : down}" fill="none" stroke-width="2"/>`;
            content += `<path d="M${x(selected)} 8V242M0 ${y(bar.close)}H${priceWidth}" stroke="var(--action)" stroke-dasharray="3 4"/><circle cx="${x(selected)}" cy="${y(bar.close)}" r="3" fill="var(--action)"/>`;
            plot.innerHTML = `<svg viewBox="0 0 ${width} 248" width="100%" height="248" aria-hidden="true">${content}</svg>`;
            times.replaceChildren(node('span', '', shown[0].time), node('span', '', shown.at(-1).time));
        }
        function refresh() {
            try {
                const data = JSON.parse(bridge.getChartData(stock.id, range));
                if (!data.success) throw new Error(data.message || 'Grafik belum tersedia');
                bars = (data.bars || []).filter(bar => ['open', 'high', 'low', 'close', 'timestamp'].every(key => Number.isFinite(Number(bar[key]))));
                status.textContent = data.historyComplete ? '' : 'Histori tersedia sejauh transaksi tercatat.';
                render();
            } catch (error) { status.textContent = error.message; }
        }
        plot.onpointerdown = event => {
            pointers.set(event.pointerId, event.clientX); plot.setPointerCapture(event.pointerId);
            if (pointers.size === 2) { pinch = Math.abs([...pointers.values()][0] - [...pointers.values()][1]); drag = null; }
            else { drag = { x: event.clientX, end: endIndex() }; if (mode === 'read') selectAt(event.clientX); }
        };
        plot.onpointermove = event => {
            if (!pointers.has(event.pointerId)) return;
            pointers.set(event.pointerId, event.clientX);
            if (pointers.size === 2) {
                const distance = Math.abs([...pointers.values()][0] - [...pointers.values()][1]);
                if (pinch > 0 && distance > 0 && Math.abs(distance - pinch) > 10) { zoom(pinch / distance); pinch = distance; }
            } else if (drag && mode === 'pan' && bars.length) {
                const size = Math.min(bars.length, Number.isFinite(count) ? count : bars.length);
                const end = Math.max(size - 1, Math.min(bars.length - 1, drag.end - Math.round((event.clientX - drag.x) / Math.max(1, plot.clientWidth - 64) * size)));
                endTime = end === bars.length - 1 ? null : Number(bars[end].timestamp); render();
            } else if (mode === 'read') selectAt(event.clientX);
        };
        plot.onpointerup = plot.onpointercancel = plot.onlostpointercapture = event => { pointers.delete(event.pointerId); drag = pinch = null; };
        plot.onkeydown = event => {
            if (!shown.length || !['ArrowLeft', 'ArrowRight', 'Home', 'End', '+', '-'].includes(event.key)) return;
            event.preventDefault();
            if (event.key === '+' || event.key === '-') { zoom(event.key === '+' ? 1 / 1.5 : 1.5); return; }
            let index = selectedTime == null ? shown.length - 1 : shown.findIndex(bar => Number(bar.timestamp) >= selectedTime);
            index = event.key === 'Home' ? 0 : event.key === 'End' ? shown.length - 1 : Math.max(0, Math.min(shown.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)));
            selectedTime = Number(shown[index].timestamp); render();
        };
        const escape = event => { if (event.key === 'Escape' && expanded) { event.preventDefault(); event.stopPropagation(); setExpanded(false); } };
        wrapper.addEventListener('keydown', escape);
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
            if (plot.clientWidth !== previousWidth) { previousWidth = plot.clientWidth; render(); }
        });
        observer?.observe(plot);
        panel.refreshChart = refresh;
        panel.disposeChart = () => { if (expanded) setExpanded(false); disposed = true; observer?.disconnect(); wrapper.removeEventListener('keydown', escape); pointers.clear(); };
        refresh();
    }

    function openIndexDetail(index) {
        const panel = showFlow('Detail Indeks');
        playUiEntrance(panel, 160, 0);
        panel.closest('.flow-page')?.classList.add('market-flow');
        if (!bridge.getIndexDetail) {
            flowText(panel, 'Indeks', 'Detail indeks pasar belum tersedia.'); return;
        }
        try {
            const detail = JSON.parse(bridge.getIndexDetail(index.id));
            if (detail.unavailable) {
                flowText(panel, 'Status Kawasan', 'Kawasan sudah dipetakan, data emiten belum disediakan.');
                flowText(panel, 'Penjelasan', detail.message || 'Game belum mendukung aturan perdagangan dan mata uang bursa regional ini.');
                return;
            }
            if (!detail.success) throw new Error(detail.message || 'Detail indeks belum tersedia');

            // Kartu ringkas indeks (Anotasi A & Pilihan Pemilik)
            const indexCard = node('section', 'card prototype-index-card');
            indexCard.style.padding = '16px';
            indexCard.style.borderRadius = '12px';
            indexCard.style.marginBottom = '12px';
            indexCard.style.background = 'var(--surface-raised)';
            indexCard.innerHTML = `
                <p style="font-size:0.95rem; font-weight:700; color:var(--text); margin:0 0 4px;">${detail.ticker} · ${detail.name} (${detail.exchange})</p>
                <strong style="font-size:1.6rem; color:var(--action); display:block; margin:6px 0;">${detail.value} ${detail.unit}</strong>
                <p style="font-size:0.75rem; color:var(--text-secondary); margin:0;">${detail.name} · ${detail.gameDate} ${detail.gameTime}</p>
            `;
            panel.append(indexCard);

            const details = node('details', 'card');
            details.style.marginBottom = '12px';
            details.innerHTML = `<summary style="font-weight:700; cursor:pointer; padding:4px 0;">Lihat informasi & metodologi</summary>`;
            flowText(details, 'Sumber', detail.sourceLabel);
            const methodMap = {
                'MARKET_CAP_WEIGHTED': 'Bobot Kapitalisasi Pasar (Free-Float Adjusted)',
                'PRICE_WEIGHTED': 'Bobot Rata-rata Harga Saham',
                'EQUAL_WEIGHTED': 'Bobot Rata-rata Sama (Equal-Weighted)'
            };
            flowText(details, 'Metode', methodMap[detail.method] || detail.method);
            flowText(details, 'Periode berlaku', detail.validFrom);
            flowText(details, 'Batas', detail.limitations);
            if (!detail.historyAvailable) flowText(details, 'Grafik', 'Histori indeks belum tersedia; tidak menampilkan grafik contoh.');
            panel.append(details);

            const instruments = JSON.parse(bridge.getInstruments('', detail.exchange, null, true));
            const memberIds = new Set((detail.members || []).map(member => member.instrumentId));
            const search = node('input', 'input-field');
            search.type = 'search';
            search.placeholder = 'Cari saham';
            search.setAttribute('aria-label', 'Cari saham anggota ' + detail.ticker);
            const list = node('div', 'index-stock-list');
            const renderMembers = () => {
                const query = search.value.trim().toLocaleLowerCase('id-ID');
                list.replaceChildren();
                instruments.filter(stock => memberIds.has(stock.id)
                    && (!query || (stock.ticker + ' ' + stock.name).toLocaleLowerCase('id-ID').includes(query)))
                    .forEach(stock => {
                        const row = createStockListItem(stock);
                        row.dataset.indexMember = stock.id;
                        list.append(row);
                    });
                if (!list.childElementCount) list.append(node('p', 'muted', 'Saham tidak ditemukan.'));
            };
            search.oninput = renderMembers;
            panel.append(search, list);
            panel.append(details);
            renderMembers();
        } catch (error) { flowText(panel, 'Indeks gagal dimuat', error.message); }
    }

    function openInstrumentDetail(stock, restoredFundTab = 'ringkasan') {
        const panel = showFlow(stock.ticker);
        if (clockSyncRunning) {
            flowText(panel, 'Emiten', 'Menyelaraskan progres…');
            clockSyncPromise.then(() => { if (panel.isConnected) openInstrumentDetail(stock, restoredFundTab); })
                .catch(error => { if (panel.isConnected) flowText(panel, 'Gagal menyelaraskan progres', error.message); });
            return;
        }
        activeDetailStock = stock;
        panel.setAttribute('data-stock-id', stock.id);
        panel.append(createIssuerLogo(stock));
        panel.closest('.flow-page')?.setAttribute('data-stock-id', stock.id);

        // Pasang Bintang Watchlist di Kanan Atas Header (Comment 6)
        if (bridge.toggleWatchlist) {
            const flowHeader = panel.closest('.flow-page')?.querySelector('.flow-header');
            if (flowHeader && !flowHeader.querySelector('.watchlist-star-header-btn')) {
                const starTopBtn = document.createElement('button');
                starTopBtn.type = 'button';
                starTopBtn.className = 'watchlist-star-header-btn';
                starTopBtn.setAttribute('aria-label', stock.isWatchlist ? 'Hapus dari watchlist' : 'Tambah ke watchlist');
                starTopBtn.setAttribute('aria-pressed', String(Boolean(stock.isWatchlist)));
                starTopBtn.style.cssText = 'background:none; border:none; font-size:1.6rem; color:var(--gold); cursor:pointer; padding:2px 8px; line-height:1; flex-shrink:0; margin-left:auto;';
                starTopBtn.innerHTML = stock.isWatchlist ? '★' : '☆';
                starTopBtn.onclick = () => {
                    try {
                        const result = JSON.parse(bridge.toggleWatchlist(stock.id));
                        if (!result.success) throw new Error(result.message || 'Pantauan belum dapat diperbarui.');
                        stock.isWatchlist = result.inWatchlist;
                        starTopBtn.innerHTML = stock.isWatchlist ? '★' : '☆';
                        starTopBtn.setAttribute('aria-pressed', String(Boolean(stock.isWatchlist)));
                        starTopBtn.setAttribute('aria-label', stock.isWatchlist ? 'Hapus dari watchlist' : 'Tambah ke watchlist');
                        playUiAccent(starTopBtn);
                        loadStocks();
                    } catch (e) { showGameToast('info', 'Pantauan belum diperbarui', e.message); }
                };
                flowHeader.appendChild(starTopBtn);
            }
        }

        metricCard(panel, stock.ticker + ' · ' + stock.exchange, stock.currentPrice, stock.name);
        flowText(panel, 'Kategori / sektor', stock.sector);

        const chartWrapper = node('section');
        chartWrapper.id = 'instrument-chart-section';
        panel.append(chartWrapper);
        mountInstrumentChart(chartWrapper, panel, stock);

        // Rincian Kepemilikan Pengguna (Hanya tampil jika memiliki posisi > 0)
        if (currentAccount && bridge.getPortfolio) {
            try {
                const port = JSON.parse(bridge.getPortfolio(currentAccount.id));
                const myPos = (port.positions || []).find(p => p.instrumentId === stock.id);
                if (myPos && Number(myPos.quantity) > 0) {
                    const holdingsCard = document.createElement('div');
                    holdingsCard.id = 'detail-holdings-card';
                    holdingsCard.classList.add('card');
                    flowText(holdingsCard, 'Kepemilikan di portofolio', `${myPos.quantity} saham${stock.lotSize > 0 ? ' (' + Math.floor(myPos.quantity / stock.lotSize) + ' lot)' : ''}`);
                    flowText(holdingsCard, 'Nilai posisi', myPos.marketValue);
                    panel.appendChild(holdingsCard);
                }
            } catch(e) {}
        }

        // Key Market Stats (Stockbit 3x3 Grid) Sesuai Referensi Pengguna
        const rawCurrent = parseCleanPrice(stock.currentPriceRaw || stock.currentPrice);

        // SINTESA MODUL 2: Radar Diskon Saham & Nilai Wajar Fundamental (VirCal)
        let fairValueNum = parseCleanPrice(stock.intrinsicValue);
        if (!fairValueNum || fairValueNum <= 0) {
            fairValueNum = rawCurrent;
        }
        let gapRate = 0.0;
        if (rawCurrent > 0) {
            gapRate = ((fairValueNum - rawCurrent) / rawCurrent) * 100.0;
        }
        let signalClass = 'neutral';
        let signalText = 'Harga Wajar (Hold)';
        if (gapRate >= 15.0) {
            signalClass = 'pos';
            signalText = `Diskon ${gapRate.toFixed(1)}% (Strong Buy)`;
        } else if (gapRate >= 5.0) {
            signalClass = 'pos';
            signalText = `Diskon ${gapRate.toFixed(1)}% (Buy)`;
        } else if (gapRate <= -5.0) {
            signalClass = 'neg';
            signalText = `Premium ${Math.abs(gapRate).toFixed(1)}% (Sell)`;
        }

        // Strip Nilai Wajar dihilangkan dari detail saham sesuai instruksi pemilik (Comment 2)

        const statValues = marketStatsValues(stock);

        const statsGrid = document.createElement('div');
        statsGrid.className = 'market-stats-card';
        statsGrid.style.cssText = 'margin:12px 0; background:var(--surface); border:1px solid rgba(227, 189, 127, 0.25); border-radius:12px; padding:10px 12px; width:100%; box-sizing:border-box;';
        statsGrid.innerHTML = `
            <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px 10px; font-variant-numeric:tabular-nums;">
                <!-- Row 1 -->
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">Open</span>
                    <strong data-price-field="openPriceRaw" style="color:var(--text); font-weight:700; font-size:0.85rem;">${statValues.openPriceRaw}</strong>
                </div>
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">Prev</span>
                    <strong data-price-field="previousCloseRaw" style="color:var(--text); font-weight:700; font-size:0.85rem;">${statValues.previousCloseRaw}</strong>
                </div>
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">Lot</span>
                    <strong data-price-field="volumeLots" style="color:var(--positive); font-weight:700; font-size:0.85rem;">${statValues.volumeLots}</strong>
                </div>

                <!-- Row 2 -->
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">High</span>
                    <strong data-price-field="highPriceRaw" style="color:var(--positive); font-weight:700; font-size:0.85rem;">${statValues.highPriceRaw}</strong>
                </div>
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">ARA</span>
                    <strong style="color:var(--teal); font-weight:700; font-size:0.85rem;"><span data-price-field="dailyCeilingRaw">${statValues.dailyCeilingRaw}</span> <small style="font-size:0.75rem;">⮝</small></strong>
                </div>
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">Val</span>
                    <strong data-price-field="dayValueRaw" style="color:var(--positive); font-weight:700; font-size:0.85rem;">${statValues.dayValueRaw}</strong>
                </div>

                <!-- Row 3 -->
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">Low</span>
                    <strong data-price-field="lowPriceRaw" style="color:var(--negative); font-weight:700; font-size:0.85rem;">${statValues.lowPriceRaw}</strong>
                </div>
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">ARB</span>
                    <strong style="color:var(--negative); font-weight:700; font-size:0.85rem;"><span data-price-field="dailyFloorRaw">${statValues.dailyFloorRaw}</span> <small style="font-size:0.75rem;">⮟</small></strong>
                </div>
                <div style="display:flex; flex-direction:column; gap:2px;">
                    <span style="color:var(--text-secondary); font-size:0.68rem; text-transform:uppercase; font-weight:600;">Avg</span>
                    <strong data-price-field="avgPriceRaw" style="color:var(--positive); font-weight:700; font-size:0.85rem;">${statValues.avgPriceRaw}</strong>
                </div>
            </div>
        `;
        panel.appendChild(statsGrid);

        // Order Book
        let book = null;
        if (bridge.getOrderBook) {
            try {
                book = JSON.parse(bridge.getOrderBook(stock.id));
                const statusRow = flowText(panel, 'Status pasar', book ? (book.haltState || 'NORMAL') : 'NORMAL');
                statusRow.id = 'detail-market-status-row';

                const bookSection = document.createElement('div');
                bookSection.innerHTML = `
                    <h3 style="margin: 12px 0 6px; font-size: 0.95rem;">Order Book (10 Tingkat)</h3>
                    <div class="table-scroll" tabindex="0" aria-label="Antrean harga beli dan jual"><table class="depth-table">
                        <thead><tr><th>Bid Qty</th><th>Bid (Klik Jual)</th><th>Ask (Klik Beli)</th><th>Ask Qty</th></tr></thead>
                        <tbody>
                            ${Array.from({ length: Math.max((book.bids || []).length, (book.asks || []).length, 3) }).map((_, i) => {
                                const b = (book.bids || [])[i] || { price: '-', quantity: '-' };
                                const a = (book.asks || [])[i] || { price: '-', quantity: '-' };
                                return `<tr>
                                    <td class="depth-bid">${b.quantity}</td>
                                    <td class="positive clickable-price" data-side="SELL" data-price="${b.price}" style="cursor:pointer;" title="Klik untuk jual pada harga antrean bid">${b.price}</td>
                                    <td class="negative clickable-price" data-side="BUY" data-price="${a.price}" style="cursor:pointer;" title="Klik untuk beli pada harga antrean ask">${a.price}</td>
                                    <td class="depth-ask">${a.quantity}</td>
                                </tr>`;
                            }).join('')}
                        </tbody>
                    </table></div>
                `;
                const depthTbl = bookSection.querySelector('.depth-table');
                if (depthTbl) {
                    depthTbl.addEventListener('click', (e) => {
                        const cell = e.target.closest('.clickable-price');
                        if (!cell) return;
                        const rawPrice = cell.dataset.price;
                        if (rawPrice && rawPrice !== '-') {
                            const side = cell.dataset.side || 'BUY';
                            if ((side === 'SELL' ? btnSell : btnBuy).disabled) return;
                            openOrderTicket(stock, side, rawPrice);
                        }
                    });
                }
                panel.appendChild(bookSection);
                // Running Trade / Tape Dihapus Sesuai Permintaan Pengguna (Comment 4)
            } catch (error) { flowText(panel, 'Antrean gagal dimuat', error.message); }
        } else flowText(panel, 'Antrean', 'Bridge domain tidak tersedia pada pratinjau ini');

        // Data Fundamental & Profil Emiten (R08)
        let fundamentals = null;
        let companyProfile = null;
        if (bridge.getIssuerFundamentals) {
            try {
                const fRes = JSON.parse(bridge.getIssuerFundamentals(stock.id));
                if (fRes && fRes.success) fundamentals = fRes;
            } catch(e) {}
        }
        if (bridge.getCompanyProfile) {
            try {
                const profRes = JSON.parse(bridge.getCompanyProfile(stock.id));
                if (profRes && profRes.success) companyProfile = profRes;
            } catch(e) {}
        }

        const fundContainer = document.createElement('section');
        fundContainer.id = 'detail-fundamentals-container';
        fundContainer.className = 'card';
        fundContainer.style.marginTop = '12px';

        const fundNav = document.createElement('div');
        fundNav.className = 'fund-nav-bar subtab-pills-bar';
        fundNav.style.cssText = 'display:flex; gap:4px; background:rgba(0,0,0,0.4); padding:4px; border-radius:12px; border:1px solid var(--border); margin-bottom:12px; flex-wrap:nowrap;';
        const fundTabs = [
            { id: 'ringkasan', label: 'Ringkasan' },
            { id: 'valuasi', label: 'Valuasi' },
            { id: 'keuangan', label: 'Keuangan' },
            { id: 'pemegang', label: 'Pemegang' }
        ];

        const fundContent = document.createElement('div');
        fundContent.id = 'fund-content-box';
        fundContent.style.cssText = 'max-width:100%; box-sizing:border-box; overflow:hidden;';

        function renderFundTab(tabId) {
            fundNav.querySelectorAll('button').forEach(b => {
                const active = b.dataset.tabId === tabId;
                b.className = 'subtab-pill' + (active ? ' active' : '');
                b.setAttribute('aria-pressed', String(active));
            });
            fundContent.replaceChildren();
            if (stock.id === EARNINGS_ISSUER && ['ringkasan', 'keuangan'].includes(tabId))
                earningsEntry(fundContent, 'market', () => openInstrumentDetail(stock, tabId));
            if (stock.id === EARNINGS_ISSUER && tabId === 'keuangan' && fundContent.querySelector('.earn-entry'))
                fundContent.append(node('p', 'earn-source-note', 'Fundamental berjalan · Angka di bawah mengikuti harga saham saat ini.'));

            if (tabId === 'ringkasan') {
                if (companyProfile) {
                    const desc = document.createElement('p');
                    desc.className = 'article-copy';
                    desc.textContent = companyProfile.description;
                    fundContent.appendChild(desc);
                }
            } else if (tabId === 'valuasi' && fundamentals) {
                const v = fundamentals.valuationRatios || {};
                flowText(fundContent, 'Kapitalisasi pasar (market cap)', formatMoney(v.marketCap, fundamentals.currency));
                flowText(fundContent, 'Laba per saham (EPS)', formatMoney(v.eps, fundamentals.currency, 2));
                flowText(fundContent, 'Price-to-Earnings Ratio (PER)', v.per || 'N/A');
                flowText(fundContent, 'Price-to-Book Value (PBV)', v.pbv || 'N/A');
                flowText(fundContent, 'Return on Equity (ROE)', v.roe || 'N/A');
                flowText(fundContent, 'Return on Assets (ROA)', v.roa || 'N/A');
                flowText(fundContent, 'Debt-to-Equity Ratio (DER)', v.der || 'N/A');
                flowText(fundContent, 'Dividen per saham', formatMoney(v.dividendPerShare, fundamentals.currency, 2));
                flowText(fundContent, 'Rasio pembagian dividen', v.dividendPayoutRatio);
                flowText(fundContent, 'Dividend yield', v.dividendYield);
            } else if (tabId === 'keuangan' && fundamentals) {
                const bs = fundamentals.balanceSheet || {};
                const is = fundamentals.incomeStatement || {};
                const cf = fundamentals.cashFlow || {};

                const hNeraca = document.createElement('h4');
                hNeraca.className = 'card-title';
                hNeraca.textContent = '1. Neraca Keuangan (Aset = Liabilitas + Ekuitas)';
                fundContent.appendChild(hNeraca);
                flowText(fundContent, 'Total aset', formatMoney(bs.totalAssets, fundamentals.currency));
                flowText(fundContent, 'Total liabilitas (kewajiban)', formatMoney(bs.totalLiabilities, fundamentals.currency));
                flowText(fundContent, 'Total ekuitas bersih', formatMoney(bs.totalEquity, fundamentals.currency));

                const hLaba = document.createElement('h4');
                hLaba.className = 'card-title';
                hLaba.textContent = '2. Laporan Laba Rugi (Pendapatan & Laba Bersih)';
                fundContent.appendChild(hLaba);
                flowText(fundContent, 'Total pendapatan (revenue)', formatMoney(is.totalRevenue, fundamentals.currency));
                flowText(fundContent, 'Laba usaha (operating profit)', formatMoney(is.operatingProfit, fundamentals.currency));
                flowText(fundContent, 'Laba bersih (net profit)', formatMoney(is.netProfit, fundamentals.currency));

                const hArus = document.createElement('h4');
                hArus.className = 'card-title';
                hArus.textContent = '3. Laporan Arus Kas (CFO + CFI + CFF)';
                fundContent.appendChild(hArus);
                flowText(fundContent, 'Arus kas operasional (CFO)', formatMoney(cf.cfo, fundamentals.currency));
                flowText(fundContent, 'Arus kas investasi capex (CFI)', formatMoney(cf.cfi, fundamentals.currency));
                flowText(fundContent, 'Arus kas pendanaan (CFF)', formatMoney(cf.cff, fundamentals.currency));
                flowText(fundContent, 'Arus kas bersih', formatMoney(cf.netCashflow, fundamentals.currency));
            } else if (tabId === 'pemegang') {
                mountIssuerOwnership(fundContent, stock.id);
            }
        }

        fundTabs.forEach(t => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.tabId = t.id;
            btn.className = 'subtab-pill' + (t.id === 'ringkasan' ? ' active' : '');
            btn.textContent = t.label;
            btn.style.cssText = 'flex:1 1 0; min-width:0; padding:8px 2px; font-size:0.76rem; font-weight:700; text-align:center; border-radius:8px; border:1px solid transparent; white-space:nowrap;';
            btn.onclick = () => renderFundTab(t.id);
            fundNav.appendChild(btn);
        });

        fundContainer.append(fundNav, fundContent);
        panel.appendChild(fundContainer);
        renderFundTab(restoredFundTab);

        const issuerNews = node('section', 'card issuer-news');
        issuerNews.append(node('h2', 'card-title', 'Berita terkait'));
        try {
            const feed = JSON.parse(bridge.getResearchFeed());
            if (feed.success === false || !Array.isArray(feed.news)) throw new Error(feed.message || 'Berita belum dapat dimuat.');
            const related = feed.news.filter(news => !news.releaseId && (news.relatedTicker === stock.ticker || news.affectedSector === stock.sector));
            rememberNews(related);
            if (!related.length) emptyState(issuerNews, 'Belum ada berita terkait', 'Berita yang sudah tersedia akan muncul di sini.');
            related.forEach(news => {
                const item = node('article', 'news-card');
                item.append(node('h3', '', news.headline), node('p', '', `${news.categoryLabel} · Estimasi: ${news.direction} ${news.estimatedRange || ''}`), newsEffectNode(news));
                flowButton(item, 'Baca ' + news.headline, () => openNewsDetail(news, () => openInstrumentDetail(stock)));
                issuerNews.append(item);
            });
        } catch (error) { issuerNews.append(node('p', 'notice', 'Berita terkait belum dapat dimuat. Coba buka kembali rincian emiten.')); }
        panel.append(issuerNews);

        const isHalted = book && book.haltState && book.haltState !== 'NORMAL';
        if (isHalted) {
            const suspNotice = node('p', 'notice', '⛔ Perdagangan saham disuspensi sementara oleh bursa (ARA/ARB). Transaksi ditutup.');
            suspNotice.id = 'detail-suspension-notice';
            panel.appendChild(suspNotice);
        }
        // Dual Actions Dock: JUAL & BELI (Fixed di dasar di atas tab)
        panel.style.paddingBottom = '180px';
        const dock = node('div', 'detail-actions-dock');
        const btnSell = node('button', 'btn-detail-sell', 'JUAL');
        btnSell.setAttribute('aria-label', `Jual ${stock.ticker}`);
        btnSell.onclick = () => openOrderTicket(stock, 'SELL');

        const btnBuy = node('button', 'btn-detail-buy', 'BELI');
        btnBuy.setAttribute('aria-label', `Beli ${stock.ticker}`);
        updateInstrumentTradeAccess(btnBuy, btnSell, stock, isHalted);
        btnBuy.onclick = () => openOrderTicket(stock, 'BUY');

        dock.append(btnSell, btnBuy);
        panel.appendChild(dock);
        playUiEntrance(panel, 160, 0);
    }
    function showOrderReview(preview, draft) {
        const reviewedInstrument = selectedInstrument;
        closeOrderTicket();
        orderDraft = draft; orderPreview = preview;
        const reviewCreatedTime = Date.now();
        const sale = preview.sellEstimate;
        const panel = showFlow(sale ? 'Tinjau jual' : 'Tinjau order', true);
        panel.closest('.flow-page').classList.add('order-review-sheet');
        playUiEntrance(panel.closest('.flow-page'), 200);
        const identity = node('div', 'portrait-identity');
        identity.append(portraitImage('icon_nav_pasar.svg'), node('strong', '', reviewedInstrument?.ticker || draft.instrumentId));
        if (reviewedInstrument?.name) identity.append(node('span', '', reviewedInstrument.name));
        panel.append(identity);
        const execution = node('details', 'order-execution-details');
        execution.append(node('summary', '', 'Rincian eksekusi'));
        if (sale) {
            const ticker = reviewedInstrument?.ticker || draft.instrumentId.split(':').at(-1);
            const lotSize = reviewedInstrument?.lotSize;
            const quantity = lotSize > 1 ? `${draft.quantity / lotSize} lot` : `${draft.quantity} saham`;
            flowText(panel, ticker, quantity);
            panel.append(node('p', 'caption', preview.accountName));
            if (sale.kind === 'LIMIT' || sale.kind === 'MARKET') {
                flowText(panel, sale.kind === 'LIMIT' ? 'Harga Limit' : 'Harga rata-rata Market', `${sale.price} / saham`);
                panel.append(node('p', 'caption', sale.kind === 'LIMIT'
                    ? 'Jika seluruh jumlah terisi di harga Limit.'
                    : 'Perkiraan dari antrean saat ini.'));
                flowText(panel, 'Estimasi dana bersih', sale.net);
                if (sale.pnl) {
                    const label = sale.pnlSign > 0 ? 'Estimasi laba' : sale.pnlSign < 0 ? 'Estimasi rugi' : 'Estimasi impas';
                    const percent = Number(sale.pnlPercent).toLocaleString('id-ID', {maximumFractionDigits:2});
                    flowText(panel, label, `${sale.pnl} (${percent}%)`);
                } else flowText(panel, 'Estimasi laba / rugi', 'Basis biaya posisi belum tersedia');
                flowText(execution, 'Estimasi biaya jual', sale.fee);
                if (sale.basis) flowText(execution, 'Basis biaya termasuk biaya beli', sale.basis);
            } else {
                if (sale.kind === 'TRIGGER') flowText(panel, 'Harga pemicu', sale.price);
                const reason = sale.kind === 'TRIGGER' ? 'Harga eksekusi diketahui setelah pemicu tercapai.'
                    : sale.kind === 'SESSION_CLOSED' ? 'Tersedia setelah bursa buka.'
                    : 'Antrean belum cukup untuk jual penuh.';
                flowText(panel, 'Estimasi jual', reason);
            }
            flowText(execution, 'Berlaku', draft.type === 'MARKET' ? 'Langsung' : 'Sampai dibatalkan');
        } else {
            flowText(panel, 'Akun', preview.accountName);
            flowText(panel, 'Instrumen', `${draft.instrumentId} · ${preview.currency}`);
            flowText(panel, 'Order', `${draft.side === 'BUY' ? 'Beli' : 'Jual'} · ${draft.type} · ${draft.quantity} saham`);
            flowText(panel, 'Berlaku', draft.type === 'MARKET' ? 'Langsung' : 'Sampai dibatalkan');
            flowText(panel, 'Harga / pemicu', `${draft.limitPrice || draft.triggerPrice || 'Market sesuai likuiditas'} ${preview.currency} per saham`);
        }
        panel.append(execution);
        flowText(execution, 'Estimasi fill / sisa', `${preview.estimatedFillQuantity} / ${preview.remainingQuantity} saham`);
        flowText(execution, 'Harga rata-rata / slippage', `${preview.estimatedVwap == null ? 'Tidak ada fill' : Number(preview.estimatedVwap).toLocaleString('id-ID',{maximumFractionDigits:4})} / ${preview.slippagePercent == null ? 'Belum tersedia' : Number(preview.slippagePercent).toLocaleString('id-ID',{maximumFractionDigits:3})+'%'}`);
        if (!sale) {
            flowText(execution, 'Biaya jika terisi sekarang', preview.estimatedFee);
            flowText(execution, 'Estimasi dampak kas sekarang', preview.estimatedCashImpact);
            if (draft.leverageMultiplier) {
                flowText(panel, 'Leverage', `${draft.leverageMultiplier}x`);
                flowText(panel, 'Modal sendiri', formatMoney(preview.ownCashRaw, preview.currency));
                flowText(panel, 'Pokok pinjaman', formatMoney(preview.marginPrincipalRaw, preview.currency));
                flowText(panel, 'Bunga harian game', '0,02% dari pokok utang');
            } else flowText(panel, 'Kas diperlukan', preview.requiredCash);
            flowText(panel, 'Kas tersedia', preview.availableCash);
        }
        flowText(execution, 'Batas', preview.warning);
        const reviewActions = node('div', 'order-review-actions'); panel.append(reviewActions);
        flowButton(reviewActions, 'Ubah', async () => {
            if (!reviewedInstrument) return;
            closeFlow();
            await openOrderTicket(reviewedInstrument, draft.side, draft.limitPrice || draft.triggerPrice);
            if (selectedInstrument?.id !== reviewedInstrument.id) return;
            inputOrderQty.value = draft.quantity / reviewedInstrument.lotSize;
            document.querySelector(`input[name="order-type"][value="${draft.type}"]`).checked = true;
            updateOrderEstimate();
            if (draft.leverageMultiplier) { leverageSelect.value = draft.leverageMultiplier; updateOrderEstimate(); }
        });
        const submitLabel = draft.side === 'SELL' ? 'Konfirmasi jual' : 'Kirim order';
        flowButton(reviewActions, submitLabel, async event => {
            if (Date.now() > reviewCreatedTime + 300000) {
                flowText(panel, 'Estimasi kedaluwarsa', 'Kembali ke tiket untuk meninjau ulang.'); return;
            }
            const submitButton = event.currentTarget;
            const visibilityVersion = uiVisibilityVersion;
            submitButton.disabled = true; submitButton.textContent = 'Mengirim order…';
            activeRequestId = draft.requestId;
            try {
                await paintPendingState();
                if (clockSyncRunning) await clockSyncPromise;
                if (!submitButton.isConnected) return;
                if (document.hidden || visibilityVersion !== uiVisibilityVersion) {
                    submitButton.disabled = false;
                    submitButton.textContent = submitLabel;
                    return;
                }
                const result = JSON.parse(bridge.submitOrder(JSON.stringify(draft)));
                showOrderReceipt(result, true);
                refreshSnapshot();
                const filledShares = (result.filledQuantity != null) ? result.filledQuantity : draft.quantity;
                if (result.status === 'FILLED') {
                    showGameToast('success', 'Order Terisi Penuh!', `${draft.side === 'BUY' ? 'Beli' : 'Jual'} ${filledShares} saham ${draft.instrumentId}`, 'ORDER_FILL:' + draft.requestId);
                } else if (result.status === 'PARTIALLY_FILLED') {
                    showGameToast('info', 'Order Terisi Sebagian', `${draft.side === 'BUY' ? 'Beli' : 'Jual'} ${result.filledQuantity} saham ${draft.instrumentId} (sisa ${result.remainingQuantity} saham)`, 'ORDER_PARTIAL:' + draft.requestId + ':' + result.filledQuantity);
                } else if (result.status === 'OPEN') {
                    showGameToast('info', 'Order Masuk Antrean', `${draft.side === 'BUY' ? 'Beli' : 'Jual'} ${draft.quantity} saham ${draft.instrumentId} (${draft.type === 'LIMIT' ? 'Limit ' + (draft.limitPrice || '') : 'Market'})`, 'ORDER_OPEN:' + draft.requestId);
                } else if (result.status === 'PENDING_TRIGGER') {
                    showGameToast('info', 'Order Pemicu Tersimpan', `${draft.side === 'BUY' ? 'Beli' : 'Jual'} ${draft.quantity} saham ${draft.instrumentId} menunggu harga menyentuh ${draft.triggerPrice || ''}`, 'ORDER_TRIGGER:' + draft.requestId);
                } else if (result.status === 'REJECTED' || result.success === false) {
                    showGameToast('error', 'Order Ditolak', result.message || 'Pesanan ditolak oleh bursa.', 'ORDER_REJECT:' + draft.requestId);
                } else if (result.status === 'CANCELLED') {
                    showGameToast('info', 'Order Dibatalkan', result.message || 'Pesanan dibatalkan.', 'ORDER_CANCEL:' + draft.requestId);
                }
            } catch (error) {
                if (!submitButton.isConnected) return;
                showOrderReceipt({success:false, status:'UNKNOWN', message:'Status belum terkonfirmasi. Periksa status dengan ID yang sama.'});
                showGameToast('info', 'Status Order Belum Terkonfirmasi', error.message, 'ORDER_ERR:' + draft.requestId);
            }
        });
    }
    function showOrderReceipt(result, emphasize = false, returnTo = flowPanel?.returnTo) {
        activeReceiptRequestId = activeRequestId;
        const panel = showFlow('Status order', true);
        panel.classList.add('order-receipt');
        panel.returnTo = returnTo;
        panel.setAttribute('data-receipt-request-id', activeRequestId);
        panel.closest('.flow-page')?.setAttribute('data-receipt-request-id', activeRequestId);
        const state = result.status || 'UNKNOWN';
        const identity = node('div', 'portrait-identity');
        const instrument = result.instrumentId || orderDraft?.instrumentId;
        identity.append(portraitImage('icon_nav_pasar.svg'), node('strong', '', instrument || 'Order saham'),
            node('span', '', [result.currency || orderPreview?.currency, result.type || orderDraft?.type].filter(Boolean).join(' · ')));
        panel.append(identity);
        const statusRow = flowText(panel, 'Status', formatOrderStatus(state));
        statusRow.classList.add('order-receipt-status');
        statusRow.querySelector('strong').dataset.status = state;
        decorateOrderStatus(statusRow, state);
        if (emphasize) highlightOrderStatus(statusRow, state);
        const message = node('p', 'caption order-receipt-message', result.message);
        message.hidden = !result.message;
        panel.append(message);
        if (state === 'UNKNOWN') {
            panel.append(node('p', 'caption', 'Periksa status order ini sebelum mengirim ulang.'));
            if (activeRequestId) flowText(panel, 'ID permintaan', activeRequestId);
        }
        if (result.orderId) {
            panel.append(node('section', 'card order-receipt-totals'));
            const details = node('section', 'card portrait-finance order-receipt-details');
            details.append(node('h2', 'card-title', 'Rincian order'));
            const account = latestSnapshot?.tradingAccounts?.find(a => a.id === result.accountId);
            flowText(details, 'Akun', account?.name || orderPreview?.accountName || result.accountId);
            const formatReceiptDate = stamp => new Date(stamp).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}) + ' WIB';
            if (result.createdAt != null) flowText(details,'Waktu diajukan',formatReceiptDate(result.createdAt));
            if (['FILLED','CANCELLED','EXPIRED','REJECTED'].includes(state)) {
                flowText(details,'Waktu selesai',result.completedAt == null
                    ? 'Tanggal selesai tidak tersedia' : formatReceiptDate(result.completedAt));
            }
            if (result.lastExecutionAt != null) flowText(details,'Eksekusi terakhir',formatReceiptDate(result.lastExecutionAt));
            flowText(details,'ID order',result.orderId);
            flowText(details, 'Pesanan', `${result.side === 'BUY' ? 'Beli' : 'Jual'} · ${receiptOrderQuantity(result.quantity, result.lotSize)}`);
            if (state === 'CANCELLED' && result.filledQuantity > 0)
                flowText(details, 'Sisa dibatalkan', 'Transaksi yang sudah terisi tetap tercatat.');
            panel.append(details);
            if (result.orderCashHeldRaw != null) {
                const cash = node('section', 'card order-receipt-cash portrait-finance');
                cash.append(node('h2', 'card-title', 'Dampak pada kas'));
                panel.append(cash);
            }
            renderReceiptAmounts(panel, result);
        }
        const actions = node('div', 'order-receipt-actions');
        panel.append(actions);
        const targetInst = result.instrumentId || (orderDraft && orderDraft.instrumentId);
        if (targetInst && state === 'FILLED' && result.accountId === currentAccount?.id) {
            flowButton(actions,'Lihat posisi di Portofolio',() => {
                switchTab('aset');
                openPositionDetailModal(targetInst);
            });
        }
        if (targetInst && bridge.getInstruments) {
            flowButton(actions, `Lihat ${targetInst} di Pasar`, () => {
                try {
                    const stocks = JSON.parse(bridge.getInstruments('', '', null, true));
                    const target = stocks.find(s => s.id === targetInst || s.ticker === targetInst);
                    if (target) {
                        openInstrumentDetail(target);
                    } else {
                        switchTab('pasar');
                    }
                } catch(e) {
                    switchTab('pasar');
                }
            });
        }
        if (bridge.getOrderStatus) flowButton(actions, 'Periksa status', () => {
            try {
                const latest = bridgeResult('getOrderStatus', activeRequestId);
                showOrderReceipt(latest, statusRow.dataset.orderState !== latest.status);
            } catch (error) {
                message.textContent = error.message;
                message.hidden = false;
            }
        });
        if (bridge.cancelOrder && ['OPEN','PARTIALLY_FILLED','PENDING_TRIGGER'].includes(result.status)) {
            const cancel = flowButton(actions, result.filledQuantity > 0 ? 'Batalkan sisa' : 'Batalkan order', () => {
                if (window.confirm(`Batalkan order untuk ${receiptOrderQuantity(result.remainingQuantity, result.lotSize)} yang masih aktif?`)) {
                    try {
                        const cancelRes = JSON.parse(bridge.cancelOrder(activeRequestId));
                        showOrderReceipt(cancelRes, cancelRes.success && cancelRes.status === 'CANCELLED');
                        refreshSnapshot();
                        if (cancelRes.success) {
                            const isSell = (orderDraft && orderDraft.side === 'SELL') || cancelRes.side === 'SELL' || result.side === 'SELL';
                            const assetDesc = isSell ? 'Saham tertahan dipulihkan ke posisi.' : 'Kas tertahan dipulihkan ke saldo.';
                            showGameToast('info', 'Order Dibatalkan', `Sisa ${cancelRes.cancelledQuantity ?? result.remainingQuantity} saham dibatalkan. ${assetDesc}`, 'ORDER_CANCEL:' + activeRequestId);
                        } else {
                            showGameToast('info', 'Pembatalan Gagal', cancelRes.message || 'Order tidak dapat dibatalkan.', 'ORDER_CANCEL_FAIL:' + activeRequestId);
                        }
                    } catch(err) {
                        showGameToast('info', 'Pembatalan Gagal', err.message, 'ORDER_CANCEL_ERR:' + activeRequestId);
                    }
                }
            });
            cancel.dataset.receiptCancel = '';
            actions.prepend(cancel);
        }
    }

    function appendCorporateOffers(panel, returnTo, issuerId = null) {
        const section=node('section','corporate-group-body'); panel.append(section);
        try {
            const data=bridgeResult('corporateOfferAction',JSON.stringify({action:'list'}));
            const offers = (data.offers || []).filter(offer => !issuerId || offer.instrumentId === issuerId);
            if (!offers.length) emptyState(section,'Belum ada penawaran','Penawaran korporasi yang tersedia akan muncul di sini.');
            offers.forEach(offer=>{
                const card=node('article','card'); section.append(card);
                const names={RIGHTS_ISSUE:'Hak tebus saham baru',BUYBACK_TENDER:'Pembelian kembali saham',MERGER_TENDER:'Penawaran merger'};
                card.append(node('h3','',`${names[offer.kind] || offer.kind} · ${offer.instrumentId}`));
                flowText(card,'Status',({UPCOMING:'Belum dibuka',OPEN:'Dibuka',CLOSED:'Ditutup'})[offer.status] || offer.status);
                flowText(card,'Tanggal pencatatan',offer.recordDate); flowText(card,'Batas partisipasi',offer.deadline); flowText(card,'Penyelesaian',offer.settlementDate);
                flowText(card,'Hak tersedia',offer.availableShares == null ? offer.entitledShares : offer.availableShares);
                if (offer.kind === 'MERGER_TENDER') flowText(card,'Konversi',`${offer.targetInstrumentId || offer.targetInstrument} · rasio ${offer.exchangeRatio}`);
                else flowText(card,offer.kind === 'RIGHTS_ISSUE' ? 'Harga tebus / saham' : 'Harga tender / saham',`${offer.currency || 'IDR'} ${offer.cashPrice}`);
                flowButton(card,'Lihat penawaran',()=>openCorporateOfferDetail(offer,returnTo));
            });
        } catch(error) { flowText(section,'Penawaran belum dapat dimuat',error.message); }
    }

    function openCorporateOfferDetail(offer, returnTo) {
        const panel=showFlow(`Penawaran · ${offer.instrumentId}`);
        panel.returnTo = returnTo;
        flowText(panel,'Jenis',({RIGHTS_ISSUE:'Rights issue',BUYBACK_TENDER:'Tender buyback',MERGER_TENDER:'Tender merger'})[offer.kind] || offer.kind);
        flowText(panel,'Hak tercatat',offer.entitledShares); flowText(panel,'Hak terpakai',offer.usedShares || 0);
        flowText(panel,'Batas partisipasi',offer.deadline); flowText(panel,'Penyelesaian',offer.settlementDate);
        const label=node('label','','Jumlah saham'); label.htmlFor='corporate-shares';
        const input=node('input','input-field'); input.id='corporate-shares'; input.type='number'; input.min='1'; input.step='1'; input.value='1';
        const status=node('p'); status.setAttribute('role','status'); panel.append(label,input,status);
        const review=flowButton(panel,'Tinjau partisipasi',function reviewParticipation() {
            if (deferViewRead(reviewParticipation)) return;
            try {
                const request={action:'preview',offerId:offer.id || offer.offerId,shares:Number(input.value)};
                const quote=bridgeResult('corporateOfferAction',JSON.stringify(request));
                commandReview('Review partisipasi korporasi',quote,[['Instrumen',offer.instrumentId],['Jumlah saham',request.shares],['Nilai kas',`${quote.currency || 'IDR'} ${quote.amount || quote.reservedCash || '0'}`],['Penyelesaian',offer.settlementDate]],
                    requestId=>bridge.corporateOfferAction(JSON.stringify(Object.assign({},request,{action:'participate',requestId}))),returnTo);
            } catch(error) { status.textContent=error.message; }
        });
        if (offer.status !== 'OPEN' || Number(offer.availableShares) <= 0) { review.disabled=true; status.textContent=offer.status !== 'OPEN' ? 'Partisipasi hanya tersedia selama jendela penawaran terbuka.' : 'Tidak ada hak partisipasi yang tersedia pada penawaran ini.'; }
        const participations=offer.participations || offer.requests || [];
        if (!participations.length) flowText(panel,'Partisipasi','Belum ada permintaan untuk penawaran ini.');
        participations.forEach(receipt=>{
            const card=node('section','card'); panel.append(card);
            flowText(card,'ID permintaan',receipt.requestId); flowText(card,'Jumlah',receipt.shares); flowText(card,'Status',receipt.status);
            if (receipt.status === 'RESERVED' && offer.status === 'OPEN') flowButton(card,'Batalkan partisipasi',()=>{
                try {
                    bridgeResult('corporateOfferAction',JSON.stringify({action:'cancel',requestId:receipt.requestId}));
                    refreshSnapshot(); returnTo();
                } catch(error) { status.textContent=error.message; }
            });
        });
    }

    function gameWib(timestamp) {
        return timestamp == null ? null : new Date(timestamp).toLocaleString('id-ID', {timeZone: 'Asia/Jakarta'}) + ' WIB';
    }

    function shareCount(amount) {
        return amount == null ? 'Belum tersedia' : Number(amount).toLocaleString('id-ID') + ' saham';
    }

    function openCompanyInsolvency(company, review = null, confirmed = false, returnTo = null) {
        if (deferViewRead(openCompanyInsolvency, ...arguments)) return;
        const panel = showFlow(confirmed ? 'Konfirmasi pengajuan pailit' : 'Pengajuan pailit', true);
        panel.returnTo = confirmed ? () => openCompanyInsolvency(company, null, false, returnTo)
            : returnTo || (() => openCompanyDetailModal(company, 'keuangan'));
        try {
            review ||= bridgeResult('previewCompanyInsolvency', company.id);
            const receipt = review.receipt;
            const financials = receipt?.review || review;
            const compact = !receipt && String(company.sector || company.sectorModel || '').toUpperCase() === 'RITEL';
            const card = node('section', 'card');
            if (compact) {
                panel.classList.add('tycoon-flow', 'retail-insolvency');
                const identity = node('div', 'retail-identity');
                const name = node('div');
                name.append(node('small', '', 'Usaha / Ritel'), node('h2', '', company.name));
                identity.append(companyArt('RITEL'), name);
                card.append(identity);
            } else card.append(node('h2', 'card-title', company.name));
            panel.append(card);
            const status = receipt ? receipt.status === 'CLOSED' ? 'Usaha ditutup' : 'Dalam penyelesaian'
                : review.eligible ? 'Memenuhi syarat' : 'Belum memenuhi syarat';
            const details = compact ? node('details', 'insolvency-details') : card;
            if (compact) {
                card.append(node('p', 'insolvency-status', status));
                const amounts = node('div', 'insolvency-amounts');
                for (const [key, label] of [['dueLiabilities', 'Kewajiban jatuh tempo'], ['availableCash', 'Kas tersedia']]) {
                    const value = formatMoney(financials[key]);
                    const row = flowText(amounts, label, value);
                    row.classList.toggle('long-amount', value.length > 15);
                }
                card.append(amounts);
                details.append(node('summary', '', 'Rincian keuangan'));
            } else flowText(card, 'Status', status);
            flowText(details, 'Data ditinjau', gameWib(financials.asOf));
            for (const [key, label] of [['availableCash', 'Kas tersedia'], ['assetEstimate', 'Estimasi aset di luar kas'],
                ['dueLiabilities', 'Kewajiban jatuh tempo'], ['totalLiabilities', 'Total kewajiban'], ['payrollArrears', 'Tunggakan gaji']]) {
                if (!compact || !['availableCash', 'dueLiabilities'].includes(key))
                    flowText(details, label, formatMoney(financials[key]));
            }
            if (!receipt) {
                flowText(details, 'Jatuh tempo tertua terverifikasi', gameWib(financials.oldestVerifiedDueAt));
                if (compact) card.append(details);
                const requirements = node('section', compact ? 'insolvency-terms' : 'card');
                requirements.append(node('h2', 'card-title', 'Syarat pengajuan'));
                flowText(requirements, 'Tunggakan minimal 3 hari game', !review.dueDatesVerified ? 'Tanggal belum terverifikasi'
                    : review.agedArrears ? 'Terpenuhi' : 'Belum terpenuhi');
                flowText(requirements, 'Kas kurang untuk tagihan jatuh tempo', review.cashShortfall ? 'Terpenuhi' : 'Belum terpenuhi');
                flowText(requirements, 'Kas dan aset kurang untuk semua utang', review.balanceSheetDeficit ? 'Terpenuhi' : 'Belum terpenuhi');
                card.append(requirements);
            } else {
                flowText(card, 'Bukti pengajuan', receipt.requestId);
                flowText(card, 'Diajukan', gameWib(receipt.acceptedAt));
                flowText(card, 'Mulai penyelesaian', gameWib(receipt.startsAt));
                if (receipt.realizations?.length) {
                    const sales = node('details', 'card');
                    sales.append(node('summary', '', 'Realisasi aset dan konversi kas'));
                    for (const item of receipt.realizations) {
                        const value = item.instrumentId ? `${shareCount(item.shares)} · ${formatMoney(item.net, item.currency)} bersih`
                            : `${formatMoney(item.usd, 'USD')} → ${formatMoney(item.idrNet)} bersih`;
                        flowText(sales, item.instrumentId || 'Konversi kas', `${value} · ${gameWib(item.timestamp)}`);
                    }
                    card.append(sales);
                }
                if (receipt.outcome) {
                    const outcome = receipt.outcome;
                    flowText(card, 'Ditutup', gameWib(outcome.closedAt));
                    flowText(card, 'Gaji dibayar', formatMoney(outcome.payrollPaid));
                    flowText(card, 'Sisa gaji tercatat', formatMoney(outcome.payrollUnpaid));
                    for (const loan of outcome.loanPayments || [])
                        flowText(card, loan.loanId, `Dibayar ${formatMoney(loan.paid)} · Sisa tercatat ${formatMoney(loan.unpaid)}`);
                    flowText(card, 'Sisa kas untuk pemilik', formatMoney(outcome.ownerSurplus));
                }
                flowButton(panel, 'Perbarui status', () => openCompanyInsolvency(company, null, false, returnTo));
            }
            for (const reason of review.blockers || []) flowText(card, 'Status pemeriksaan', reason);
            if (review.unsupportedAssets?.length) flowText(card, 'Aset perlu diperiksa', review.unsupportedAssets.join(', '));
            if (review.unsupportedClaims?.length) flowText(card, 'Klaim perlu diperiksa', review.unsupportedClaims.join(', '));
            if (receipt) return;
            const risk = node('section', compact ? 'card insolvency-risk' : 'card');
            risk.append(node('h2', 'card-title', 'Dampak jika diajukan'));
            flowText(risk, 'Penjelasan', compact
                ? 'Pengajuan bersifat final. Operasi berhenti saat pengajuan tercatat. Mulai tengah malam WIB berikutnya, aset dijual sesuai likuiditas. Kas membayar gaji dahulu, lalu pinjaman usaha secara proporsional. Sisa klaim dicatat untuk usaha. Sisa kas kembali ke pemilik.'
                : 'Operasi berhenti saat pengajuan tercatat dan pengajuan bersifat final. Mulai tengah malam WIB berikutnya, aset direalisasi sesuai likuiditas. Kas membayar gaji terlebih dahulu, lalu pinjaman usaha dibayar proporsional. Sisa klaim dicatat untuk usaha dan sisa kas setelah pembayaran kembali ke pemilik.');
            flowText(risk, 'Biaya pengajuan', 'Rp0');
            flowText(risk, 'Reputasi', 'Tanpa pengurangan tambahan');
            panel.append(risk);
            if (compact && review.eligible) {
                risk.tabIndex = -1;
                const jump = node('button', 'insolvency-jump', 'Tinjau dampak pengajuan');
                jump.type = 'button';
                jump.onclick = () => {
                    risk.focus({preventScroll:true});
                    risk.scrollIntoView({block:'start'});
                };
                card.insertBefore(jump, details);
            }
            if (!review.eligible) {
                flowButton(panel, 'Kembali ke keuangan usaha', () => closeFlow());
                return;
            }
            if (!confirmed) {
                flowButton(panel, 'Lanjut ke konfirmasi', () => openCompanyInsolvency(company, review, true, returnTo));
                return;
            }
            const request = JSON.stringify({companyId: company.id, version: review.version,
                requestId: `PAILIT-${Date.now()}-${Math.random().toString(36).slice(2,10)}`});
            const error = node('p', 'portrait-warning');
            error.setAttribute('role', 'alert');
            panel.append(error);
            flowButton(panel, 'Konfirmasi dan ajukan pailit', () => {
                try {
                    const result = JSON.parse(bridge.submitCompanyInsolvency(request));
                    if (result.status === 'REVIEW_REQUIRED') {
                        openCompanyInsolvency(company, result.preview, false, returnTo);
                        if (flowPanel) {
                            const notice = flowText(flowPanel, 'Tinjauan diperbarui', 'Kondisi usaha berubah. Periksa kembali sebelum mengajukan.');
                            notice.setAttribute('role', 'status');
                        }
                    } else if (!result.success) throw new Error(result.message || 'Pengajuan belum terkonfirmasi');
                    else {
                        refreshSnapshot();
                        openCompanyInsolvency(company, {...review, receipt: result, eligible: false}, false, returnTo || loadFirmaView);
                    }
                } catch (failure) { error.textContent = failure.message; }
            });
            flowButton(panel, 'Batalkan konfirmasi', () => closeFlow());
        } catch (error) {
            flowText(panel, 'Tinjauan belum dapat dimuat', error.message);
            flowButton(panel, 'Coba lagi', () => openCompanyInsolvency(company, null, false, returnTo));
        }
    }

    function openShareholderRights() {
        if (deferViewRead(openShareholderRights)) return;
        renderShareholderRights(showFlow('Hak Pemegang Saham'), openShareholderRights);
    }

    function renderShareholderRights(panel, returnTo) {
        const personal = latestSnapshot?.personalAccount;
        if (!personal?.id) return;
        try {
            const positions = bridgeResult('getPortfolio',personal.id).positions || [];
            const shares = positions.filter(position => position.exchange === 'IDX' || position.exchange === 'US');
            const held = new Set(shares.map(position => position.instrumentId || `${position.exchange}:${position.ticker}`));
            const agendas = bridgeResult('getShareholderAgendas').filter(a => held.has(a.instrumentId) || a.hasVoted || a.entitledShares > 0);
            const overview = node('section','card rights-overview');
            if (!panel.matches('.flow-content')) overview.append(node('h2','card-title','Hak Pemegang Saham'));
            overview.append(node('p','caption',personal.name));
            const metrics = node('dl','review-metrics');
            for (const [label,value] of [['Emiten dimiliki',shares.length],['Agenda bisa dipilih',agendas.filter(item => item.canVote).length]]) {
                const metric = node('div');
                metric.append(node('dt','',label),node('dd','',value));
                metrics.append(metric);
            }
            overview.append(metrics);
            panel.append(overview);
            const rights = node('section','card rights-list');
            rights.append(node('h2','card-title','Agenda RUPS'));
            if (!agendas.length) emptyState(rights,'Belum ada agenda untuk saham kamu','Hak suara mengikuti tanggal pencatatan.');
            agendas.forEach(agenda => {
                const status = agenda.hasVoted ? 'Sudah memilih' : agenda.canVote ? 'Bisa memilih'
                    : agenda.isClosed ? 'Selesai' : 'Belum bisa memilih';
                const row = node('button','timeline-row review-register-row');
                row.type = 'button';
                const name = node('span');
                name.append(node('strong','',agenda.instrumentId || agenda.ticker),node('small','',agenda.title),
                    node('small','',Number(agenda.entitledShares).toLocaleString('id-ID') + ' saham tercatat'));
                row.append(name,node('span','review-status',status));
                row.onclick = () => openCorporateActionModal(agenda.id,returnTo);
                rights.append(row);
            });
            flowButton(rights,'Buka dividen, penawaran saham dan agenda',() => openCorporateActionModal(null,returnTo));
            panel.append(rights);
            const card = node('section','card rights-list');
            card.append(node('h2','card-title','Saham yang kamu pegang'));
            if (!shares.length) emptyState(card,'Belum ada saham','Saham yang kamu miliki akan tampil di sini.');
            const list = node('ul','rights-share-list');
            shares.forEach(position => {
                const row = node('li');
                const id = position.instrumentId || `${position.exchange}:${position.ticker}`;
                const button = flowButton(row, `${position.ticker} · ${position.exchange} · ${shareCount(position.quantity)}`,
                    () => openIssuerRights(id, () => {
                        returnTo();
                        document.querySelector(`[data-issuer-rights="${CSS.escape(id)}"]`)?.focus();
                    }));
                button.dataset.issuerRights = id;
                list.append(row);
            });
            card.append(list);
            panel.append(card);
        } catch(error) { flowText(panel,'Data hak belum tersedia',error.message); }
    }

    function openIssuerRights(id, returnTo, selected = 'ownership', focusTab = false) {
        if (deferViewRead(openIssuerRights, ...arguments)) return;
        const ticker = id.split(':')[1];
        const compact = id === 'IDX:BBCA';
        const panel = showFlow(ticker + ' · Hak Pemegang Saham');
        if (compact) {
            panel.classList.add('tycoon-flow', 'bbca-rights');
            panel.querySelector('h1').replaceChildren(createIssuerLogo({id}), node('strong', '', ticker),
                node('span', 'rights-title', 'Hak pemegang saham'));
        }
        panel.returnTo = returnTo;
        const back = () => openIssuerRights(id, returnTo, selected);
        const nav = node('nav', 'company-local-nav issuer-rights-nav');
        nav.setAttribute('aria-label', 'Detail hak emiten');
        const content = node('section', 'card');
        panel.append(nav, content);
        const tabs = [['ownership', 'Kepemilikan'], ['actions', 'RUPS & Aksi'], ['history', 'Riwayat']];
        for (const [key, label] of tabs) {
            const button = node('button', 'subtab-pill' + (key === selected ? ' active' : ''), label);
            button.setAttribute('aria-pressed', String(key === selected));
            button.onclick = () => openIssuerRights(id, returnTo, key, true);
            nav.append(button);
        }
        if (compact && focusTab)
            nav.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
        const kindLabel = {
            SHAREHOLDER_MEETING: 'RUPS', CASH_DIVIDEND: 'Dividen tunai', STOCK_SPLIT: 'Pemecahan saham',
            IPO: 'IPO', RIGHTS_ISSUE: 'Penawaran hak beli', MATCHED_TRADE: 'Transaksi tercatat',
            DIVIDEND_RECEIVED: 'Dividen diterima', RIGHTS_EXERCISED: 'Hak beli digunakan', RIGHTS_EXPIRED: 'Hak beli kedaluwarsa'
        };
        try {
            if (selected === 'history') {
                const {changes, firstRetainedAt} = bridgeResult('getIssuerOwnershipHistory', id);
                const {history} = bridgeResult('getIssuerRightsHistory', id);
                content.append(node('h2', 'card-title', 'Perubahan kepemilikan'));
                flowText(content, 'Keterangan', 'Riwayat hanya mencakup transaksi dan bukti aksi korporasi yang masih tersimpan.');
                if (firstRetainedAt != null) flowText(content, 'Transaksi tersimpan sejak', gameWib(firstRetainedAt));
                if (!changes.length) flowText(content, 'Riwayat kepemilikan', 'Belum ada perubahan yang dapat ditampilkan');
                for (const change of changes) {
                    flowText(content, kindLabel[change.type] || 'Aksi kepemilikan', change.type === 'MATCHED_TRADE'
                        ? `${change.buyer || 'Pembeli tidak ditampilkan'} membeli ${shareCount(change.shares)} dari ${change.seller || 'penjual yang tidak ditampilkan'}`
                        : `${change.holder || 'Pemegang tercatat'} · ${change.shareDelta > 0 ? '+' : ''}${shareCount(change.shareDelta)}`);
                    flowText(content, 'Waktu', gameWib(change.timestamp) || change.executionDate);
                }
                content.append(node('h2', 'card-title', 'Hak yang kamu terima'));
                if (!history.length) flowText(content, 'Bukti hak', 'Belum ada bukti hak untuk akun pribadi');
                for (const item of history) {
                    const values = [gameWib(item.timestamp) || item.executionDate];
                    if (item.shares != null) values.push(shareCount(item.shares));
                    if (item.amount != null) values.push(formatMoney(item.amount, item.currency));
                    if (item.sharesBefore != null && item.sharesAfter != null)
                        values.push(`${shareCount(item.sharesBefore)} → ${shareCount(item.sharesAfter)}`);
                    else if (item.ratio != null) values.push(`Rasio ${item.ratio}`);
                    flowText(content, kindLabel[item.type] || 'Bukti aksi korporasi', values.filter(Boolean).join(' · '));
                }
                return;
            }
            if (selected === 'actions') {
                const {calendar} = bridgeResult('getIssuerRightsHistory', id);
                content.append(node('h2', compact && calendar.length ? 'sr-only' : 'card-title',
                    compact ? 'Agenda emiten' : 'Kalender RUPS dan aksi korporasi'));
                if (!calendar.length) flowText(content, 'Jadwal', 'Belum ada agenda atau aksi untuk emiten ini');
                const statuses = {UPCOMING: 'Terjadwal', OPEN: 'Terbuka', CLOSED: 'Selesai', EXECUTED: 'Terlaksana',
                    CANCELLED: 'Dibatalkan', OFFERING: 'Penawaran dibuka', SETTLED: 'Diselesaikan', EXPIRED: 'Kedaluwarsa'};
                for (const event of calendar) {
                    const card = node('article', compact ? 'card issuer-agenda' : 'card');
                    const status = statuses[event.status] || 'Lihat detail';
                    if (compact) card.append(node('p', 'agenda-status', status));
                    card.append(node('h3', '', event.title || kindLabel[event.type] || 'Aksi emiten'));
                    const date = value => compact && /^\d{4}-\d{2}-\d{2}$/.test(value)
                        ? new Date(value + 'T00:00:00Z').toLocaleDateString('id-ID', {day:'numeric', month:'short', year:'numeric', timeZone:'UTC'})
                        : value;
                    if (!compact) flowText(card, 'Status', status);
                    if (compact && event.deadline) flowText(card, 'Tenggat', date(event.deadline));
                    if (event.recordingDate) flowText(card, 'Tanggal pencatatan', date(event.recordingDate));
                    if (!compact && event.deadline) flowText(card, 'Tenggat', event.deadline);
                    if (event.executionDate) flowText(card, 'Pelaksanaan', date(event.executionDate));
                    if (event.recordedShares != null) flowText(card, 'Saham tercatat', shareCount(event.recordedShares));
                    if (event.entitledShares != null) flowText(card, 'Hak beli tercatat', shareCount(event.entitledShares));
                    if (event.availableShares != null) flowText(card, 'Hak beli tersisa', shareCount(event.availableShares));
                    if (event.status === 'CLOSED' && event.result)
                        flowText(card, 'Hasil', event.result === 'APPROVED' ? 'Disetujui' : 'Ditolak');
                    const meeting = event.type === 'SHAREHOLDER_MEETING';
                    const offer = ['RIGHTS_ISSUE', 'BUYBACK_TENDER', 'MERGER_TENDER'].includes(event.type);
                    flowButton(card, meeting ? event.canVote ? 'Buka agenda dan pilih suara' : compact ? 'Detail agenda' : 'Buka detail agenda'
                            : compact ? 'Detail aksi' : 'Buka aksi korporasi',
                        () => openCorporateActionModal(meeting ? event.id : null, back, offer, id));
                    content.append(card);
                }
                appendIssuerWatch(content, id, compact ? nav : null);
                return;
            }
            const snapshot = bridgeResult('getIssuerOwnership', id);
            content.append(node('h2', 'card-title', 'Posisi kepemilikanmu'));
            const percent = value => Number(value).toLocaleString('id-ID', {maximumFractionDigits: 8}) + '%';
            flowText(content, 'Saham pribadi', shareCount(snapshot.personalShares));
            flowText(content, 'Kepemilikan', snapshot.sharesOutstanding > 0 ? percent(100 * snapshot.personalShares / snapshot.sharesOutstanding) : null);
            flowText(content, 'Peringkat', snapshot.personalRank ?? 'Menunggu registri lengkap');
            flowText(content, 'Hak suara', 'Satu saham berhak pada tanggal pencatatan memberi satu suara. Jumlah suara bisa berbeda untuk tiap agenda.');
            const rights = node('details', 'card');
            rights.append(node('summary', '', 'Hak dan ambang kepemilikan'));
            content.append(rights);
            if (snapshot.rights?.available) {
                for (const [label, field, kind] of [
                    ['Ajukan agenda · 5%', 'agendaShortfall', 'AGENDA'],
                    ['Minta RUPS luar biasa · 25%', 'extraordinaryShortfall', 'EXTRAORDINARY'],
                    ['Status pemegang kendali · >50%', 'controlShortfall', null]
                ]) {
                    const shortfall = snapshot.rights[field];
                    flowText(rights, label, shortfall > 0 ? `Perlu ${shareCount(shortfall)} lagi` : 'Ambang tercapai');
                    if (shortfall === 0 && kind)
                        flowButton(rights, label.split(' · ')[0], () => openShareholderProposal(id, kind, snapshot.rights.nextRecordingDate, back));
                }
                flowText(rights, 'Penjelasan', 'Ambang memakai saham beredar dan kepemilikan akun pribadi saat mengajukan. Status kendali berlaku untuk resolusi mayoritas sederhana.');
            } else flowText(rights, 'Status', 'Ambang hak belum tersedia untuk kondisi emiten ini');

            const simulator = node('details', 'card');
            simulator.append(node('summary', '', 'Simulasi tambah saham'));
            const form = node('form');
            const input = node('input', 'input-field');
            input.id = 'issuer-simulation-lots';
            input.type = 'number';
            input.min = '1'; input.step = '1'; input.required = true; input.inputMode = 'numeric';
            const label = node('label', '', 'Jumlah lot');
            label.htmlFor = input.id;
            const result = node('div');
            result.setAttribute('role', 'status');
            form.append(label, input, node('button', 'btn-secondary', 'Hitung simulasi'));
            form.onsubmit = event => {
                event.preventDefault();
                result.replaceChildren();
                try {
                    const estimate = bridgeResult('previewIssuerOwnershipPurchase', id, input.value);
                    flowText(result, 'Tambahan saham', shareCount(estimate.addedShares));
                    flowText(result, 'Estimasi biaya termasuk fee', formatMoney(estimate.estimatedCost, estimate.currency));
                    flowText(result, 'Kepemilikan setelah simulasi', percent(estimate.projectedPercent));
                    for (const agenda of estimate.agendas.filter(item => !item.closed))
                        flowText(result, `RUPS · ${agenda.recordingDate}`, agenda.recorded
                            ? `${shareCount(agenda.recordedVotes)} sudah tercatat`
                            : `Potensi ${shareCount(agenda.potentialVotes)} saat pencatatan`);
                    flowText(result, 'Keterangan', 'Perkiraan pada harga referensi saat ini. Simulasi tidak memasang order.');
                } catch (error) { flowText(result, 'Simulasi belum tersedia', error.message); }
            };
            simulator.append(form, result);
            content.append(simulator);

            const registry = node('section', 'card');
            registry.append(node('h2', 'card-title', 'Daftar pemegang saham tercatat'));
            flowText(registry, 'Saham beredar', shareCount(snapshot.sharesOutstanding));
            flowText(registry, 'Saham tercatat', shareCount(snapshot.mappedShares));
            flowText(registry, 'Akun tercatat di bawah 1%', shareCount(snapshot.recordedBelowDisclosureShares));
            flowText(registry, 'Porsi ritel publik teridentifikasi', snapshot.recordedRetailShares == null ? null
                : `${shareCount(snapshot.recordedRetailShares)} · ${percent(100 * snapshot.recordedRetailShares / snapshot.sharesOutstanding)}`);
            flowText(registry, 'Saham belum terpetakan', shareCount(snapshot.unknownLegacyShares));
            flowText(registry, 'Keterangan', 'Porsi ritel menunjukkan akun Investor Ritel Mandiri yang tercatat dan sudah termasuk dalam saham tercatat. Total porsi publik belum tersedia.');
            const holders = snapshot.holders.filter(holder => !holder.isTreasury && (holder.meetsDisclosureThreshold || holder.isPersonalPlayer))
                .sort((a, b) => b.quantity - a.quantity);
            if (!holders.length) flowText(registry, 'Pemegang saham', 'Belum ada akun yang dapat ditampilkan');
            for (const holder of holders) {
                const title = holder.isPersonalPlayer ? `${holder.name} (kamu)` : holder.name;
                flowText(registry, title, `${shareCount(holder.quantity)} · ${holder.percent == null ? 'Persentase belum tersedia' : percent(holder.percent)}`);
                if (holder.meetsDisclosureThreshold)
                    flowButton(registry, 'Buka profil ' + title, () => openIssuerHolder(id, holder.holderId, back));
            }
            content.append(registry);
        } catch (error) {
            flowText(content, 'Data emiten belum dapat dimuat', error.message);
            flowButton(content, 'Coba lagi', back);
        }
    }

    function appendIssuerWatch(content, id, nav) {
        const watch = bridgeResult('getIssuerWatch', id);
        const alerts = node('section', nav ? 'issuer-watch' : 'card');
        if (!nav) {
            alerts.append(node('h2', 'card-title', 'Pantauan emiten'));
            flowText(alerts, 'Keterangan', 'Pantau perubahan pemegang saham utama, agenda baru, dan tenggat hak yang mendekat.');
        }
        const status = node('p');
        status.setAttribute('role', 'status');
        status.textContent = watch.enabled ? 'Pantauan aktif' : 'Pantauan nonaktif';
        alerts.append(status);
        const label = 'Pantau ' + id.split(':')[1];
        const toggle = flowButton(alerts, nav ? 'Pantau' : label, () => {
            if (nav && (clockSyncRunning || clockSyncBlocked)) return;
            try {
                watch.enabled = bridgeResult('setIssuerWatch', id, !watch.enabled).enabled;
                status.textContent = watch.enabled ? 'Pantauan aktif' : 'Pantauan nonaktif';
                toggle.setAttribute('aria-pressed', String(watch.enabled));
            } catch (error) { status.textContent = error.message; }
        });
        toggle.setAttribute('aria-pressed', String(watch.enabled));
        if (nav) {
            toggle.setAttribute('aria-label', label);
            toggle.querySelector('[aria-hidden]').remove();
            nav.after(alerts);
            flowPanel.updateIssuerWatchState = () => {
                toggle.setAttribute('aria-disabled', String(clockSyncRunning || clockSyncBlocked));
                status.textContent = clockSyncRunning ? 'Menyimpan progres…' : clockSyncBlocked ? 'Progres belum tersimpan'
                    : watch.enabled ? 'Pantauan aktif' : 'Pantauan nonaktif';
            };
            flowPanel.updateIssuerWatchState();
        } else content.append(alerts);
        const events = nav && watch.events?.length ? node('section', 'card') : alerts;
        if (events !== alerts) content.append(events);
        for (const event of watch.events || []) flowText(events, event.title, event.text);
    }

    function openIssuerHolder(id, holderId, returnTo) {
        if (deferViewRead(openIssuerHolder, ...arguments)) return;
        const panel = showFlow('Profil pemegang saham');
        panel.returnTo = returnTo;
        try {
            const holder = bridgeResult('getIssuerHolderProfile', id, holderId);
            panel.append(node('h2', 'card-title', holder.name));
            flowText(panel, 'Kepemilikan di emiten ini', shareCount(holder.shares));
            panel.append(node('h2', 'card-title', 'Posisi tercatat'));
            for (const position of holder.positions) flowText(panel, `${position.ticker} · ${position.sector}`, shareCount(position.shares));
            panel.append(node('h2', 'card-title', 'Sektor dan aktivitas beli'));
            for (const sector of holder.sectorCounts)
                flowText(panel, sector.sector, `${sector.positions} posisi · ${sector.purchaseFills} transaksi beli tersimpan`);
            panel.append(node('h2', 'card-title', 'Perubahan terakhir'));
            if (!holder.recentTrades.length) flowText(panel, 'Aktivitas tersimpan', 'Belum ada transaksi yang dapat ditampilkan');
            for (const trade of holder.recentTrades)
                flowText(panel, trade.instrumentId, `${trade.shareDelta > 0 ? '+' : ''}${shareCount(trade.shareDelta)} · ${gameWib(trade.timestamp)}`);
        } catch (error) { flowText(panel, 'Profil belum tersedia', error.message); }
    }

    function openShareholderProposal(id, kind, recordingDate, returnTo) {
        const panel = showFlow(kind === 'AGENDA' ? 'Ajukan agenda RUPS' : 'Minta RUPS luar biasa', true);
        panel.returnTo = returnTo;
        flowText(panel, 'Penjelasan', 'Pengajuan membuka agenda untuk pemegang saham yang berhak. Hasil pemungutan suara menentukan apakah usulan disetujui.');
        flowText(panel, 'Perkiraan tanggal pencatatan', recordingDate);
        const form = node('form', 'card');
        const title = node('input', 'input-field');
        const resolution = node('textarea', 'input-field');
        for (const [input, field, label, max] of [[title, 'proposal-title', 'Judul agenda', 80], [resolution, 'proposal-resolution', 'Usulan untuk diputuskan', 400]]) {
            input.id = field; input.maxLength = max; input.required = true;
            const caption = node('label', '', label);
            caption.htmlFor = field;
            form.append(caption, input);
        }
        const status = node('p');
        status.setAttribute('role', 'alert');
        const requestId = `PS05-${Date.now()}-${Math.random().toString(36).slice(2,10)}`;
        form.append(node('button', 'btn-primary', 'Konfirmasi pengajuan RUPS'), status);
        panel.append(form);
        flowButton(panel, 'Batalkan pengajuan', () => closeFlow());
        form.onsubmit = event => {
            event.preventDefault();
            try {
                const result = bridgeResult('submitShareholderProposal', JSON.stringify({
                    instrumentId: id, kind, requestId, title: title.value, resolution: resolution.value
                }));
                openCorporateActionModal(result.id, returnTo, false, id);
            } catch (error) { status.textContent = error.message; }
        };
    }

    async function openCorporateActionModal(highlightAgendaId, returnTo = null, showOffers = false, issuerId = null) {
        if (clockSyncRunning) {
            try { await clockSyncPromise; }
            catch (error) { return; }
        }
        const panel = showFlow('Aksi Korporasi & Voting RUPS');
        panel.returnTo = returnTo;
        function group(title, opened = false) {
            const disclosure = node('details','card corporate-group');
            const label = node('summary','',title);
            const content = node('div','corporate-group-body');
            disclosure.open = opened;
            disclosure.append(label,content);
            panel.append(disclosure);
            return content;
        }
        const corpSection = group('Dividen & aksi emiten', !highlightAgendaId && !showOffers);

        if (bridge.getCorporateActions) {
            try {
                const actions = JSON.parse(bridge.getCorporateActions()).filter(act => !issuerId
                    || (act.ticker.includes(':') ? act.ticker : `${act.currency === 'USD' ? 'US' : 'IDX'}:${act.ticker}`) === issuerId);
                if (!actions.length) {
                    flowText(corpSection, 'Aksi', 'Belum ada aksi korporasi terjadwal.');
                } else {
                    actions.forEach(act => {
                        const row = node('details','corporate-event');
                        const title = node('summary','corporate-event-title');
                        const action = {CASH_DIVIDEND:'Dividen tunai',STOCK_SPLIT:'Pemecahan saham'}[act.type] || 'Aksi emiten';
                        const status = act.isCancelled ? 'Dibatalkan' : act.isExecuted ? 'Terlaksana' : 'Terjadwal';
                        const identity = node('span');
                        identity.append(node('strong','',act.ticker),node('small','',action));
                        title.append(identity,node('span','review-status',status));
                        row.append(title);
                        flowText(row,act.type === 'STOCK_SPLIT' ? 'Rasio' : 'Nilai per saham',
                            `${act.valueOrRatio} ${act.currency || ''}`.trim());
                        flowText(row,'Tanggal pencatatan',act.recordingDate);
                        flowText(row,'Tanggal pelaksanaan',act.executionDate);
                        corpSection.append(row);
                    });
                }
            } catch (e) { flowText(corpSection, 'Gagal memuat aksi', e.message); }
        }
        appendCorporateOffers(group('Hak tebus & tender',showOffers),
            () => openCorporateActionModal(null,returnTo,true,issuerId), issuerId);
        const voteSection = group('Agenda RUPS', Boolean(highlightAgendaId));

        if (bridge.getShareholderAgendas) {
            try {
                const agendas = JSON.parse(bridge.getShareholderAgendas()).filter(agenda => !issuerId || agenda.instrumentId === issuerId);
                if (!agendas.length) {
                    flowText(voteSection, 'Agenda', 'Belum ada agenda RUPS yang aktif.');
                } else {
                    agendas.forEach(ag => {
                        const card = document.createElement('article');
                        card.className = 'card';
                        card.dataset.agendaId = ag.id;
                        const h = document.createElement('h3');
                        h.textContent = `${ag.ticker} · ${ag.title}`;
                        card.append(h);
                        flowText(card, 'Resolusi', ag.instrumentId === 'IDX:BBCA'
                            ? ag.resolutionText?.replace('hak recording date', 'hak pada tanggal pencatatan')
                            : ag.resolutionText);
                        const today = gameDateKey(Number(latestSnapshot?.clock?.timestamp) || anchorGameTimestamp);
                        flowText(card, 'Tanggal pencatatan', ag.recordingDate);
                        flowText(card, 'Tenggat voting', ag.deadline);
                        flowText(card, 'Hak suara tercatat', today < ag.recordingDate || ag.entitledShares == null
                            ? 'Belum ditetapkan' : shareCount(ag.entitledShares));
                        if (ag.closed || ag.isClosed) {
                            flowText(card, 'Hasil', ag.result === 'APPROVED' ? 'Disetujui' : 'Ditolak');
                            if (!ag.id.startsWith('RUPS-PLAYER-')) flowText(card, 'Konsekuensi', ag.consequence);
                        }
                        flowText(card, 'Hasil suara sementara', `Setuju: ${ag.votesFor} | Tolak: ${ag.votesAgainst} | Abstain: ${ag.votesAbstain}`);
                        flowText(card, 'Status partisipasi', ag.hasVoted ? 'Sudah memberikan suara'
                            : ag.closed || ag.isClosed ? 'Voting selesai' : ag.canVote ? 'Kamu bisa memilih'
                                : today < ag.recordingDate ? 'Menunggu tanggal pencatatan' : 'Tidak ada hak suara tercatat');

                        if (!ag.hasVoted && ag.canVote !== false && !ag.closed && !ag.isClosed && bridge.castShareholderVote) {
                            const btnGroup = document.createElement('div');
                            btnGroup.style.display = 'flex';
                            btnGroup.style.gap = '8px';
                            btnGroup.style.flexWrap = 'wrap';
                            btnGroup.style.marginTop = '8px';

                            const voteError = document.createElement('p');
                            voteError.setAttribute('role', 'alert');
                            voteError.style.color = 'var(--negative)';

                            [
                                { choice: 'FOR', label: 'Setuju' },
                                { choice: 'AGAINST', label: 'Tolak' },
                                { choice: 'ABSTAIN', label: 'Abstain' }
                            ].forEach(opt => {
                                const btn = document.createElement('button');
                                btn.className = 'btn-secondary';
                                btn.textContent = opt.label;
                                btn.onclick = () => {
                                    try {
                                        const res = JSON.parse(bridge.castShareholderVote(JSON.stringify({ agendaId: ag.id, choice: opt.choice })));
                                        if (!res.success) throw new Error(res.message);
                                        openCorporateActionModal(String(ag.id),returnTo, false, issuerId);
                                    } catch (err) { voteError.textContent = 'Gagal voting: ' + err.message; }
                                };
                                btnGroup.append(btn);
                            });
                            card.append(btnGroup, voteError);
                        }
                        voteSection.append(card);
                    });
                }
            } catch (e) { flowText(voteSection, 'Gagal memuat agenda', e.message); }
        }
        if (typeof highlightAgendaId === 'string') {
            playUiAccent(voteSection.querySelector(`[data-agenda-id="${CSS.escape(highlightAgendaId)}"]`));
        } else {
            playUiEntrance(panel, 160, 0);
        }
    }

    function appendIpoTimeline(panel, ipo) {
        const today = gameDateKey(Number(latestSnapshot?.clock?.timestamp) || anchorGameTimestamp);
        const timeline = node('ol', 'ipo-timeline');
        const stages = [
            ['Penawaran awal', ipo.bookbuildingDate, null, today >= ipo.offeringStartDate],
            ['Penawaran umum', ipo.offeringStartDate, ipo.offeringEndDate, today > ipo.offeringEndDate],
            ['Penjatahan', ipo.allotmentDate, null, ipo.isAllotted],
            ['Distribusi saham', ipo.distributionDate, null, ipo.isDistributed],
            ['Pencatatan', ipo.listingDate, null, ipo.isListed]
        ];
        panel.append(node('h3', '', 'Jadwal'));
        stages.forEach(([label, date, end, done]) => {
            const item = node('li', done ? 'done' : date && today >= date ? 'current' : '');
            item.append(node('strong', '', label), node('small', '', end && end !== date ? date + ' – ' + end : date || 'Belum dijadwalkan'));
            timeline.append(item);
        });
        panel.append(timeline);
    }

    function openIpoSubscriptionDetail(s, returnTo) {
        const panel = showFlow('Detail Pesanan e-IPO');
        panel.returnTo = returnTo;
        const identity = node('div', 'portrait-identity');
        identity.append(createIssuerLogo(s), node('strong', '', s.ticker), node('span', '', s.companyName));
        panel.append(identity);

        const orderCard = node('section', 'card portrait-finance');
        orderCard.append(node('h2', 'card-title', 'Rincian pemesanan'));
        const account = latestSnapshot?.tradingAccounts?.find(a => a.id === s.accountId);
        flowText(orderCard, 'Akun', account?.name || s.accountId);
        flowText(orderCard, 'Order ID', s.id);
        flowText(orderCard, 'Jumlah lot pemesanan', `${s.orderedLots} lot`);
        flowText(orderCard, 'Harga pelaksanaan', `${s.price} · ${s.currency}`);
        flowText(orderCard, 'Dana pemesanan', s.reservedMoney);
        panel.append(orderCard);

        const outcome = node('section', 'card portrait-finance ipo-outcome');
        const heading = node('h2', 'card-title', 'Hasil penjatahan');
        const pending = s.status === 'PENDING';
        if (s.status === 'CANCELLED') heading.prepend(portraitImage('ipo-batal.svg'));
        else if (s.status === 'ALLOTTED') heading.prepend(portraitImage('ipo-terjatah.svg'));
        else if (s.status === 'REFUNDED') heading.prepend(portraitImage('valuta.svg'));
        outcome.append(heading);
        flowText(outcome, 'Status', s.statusLabel || s.status);
        if (pending) {
            flowText(outcome, 'Dana tertahan', s.heldMoney);
        } else {
            const allotted = Number(s.allottedLots);
            outcome.append(node('strong', 'portrait-amount', `${allotted} dari ${s.orderedLots} lot`));
            if (Number(s.orderedLots) > 0) {
                const progress = node('progress', 'ipo-progress');
                progress.max = Number(s.orderedLots);
                progress.value = allotted;
                progress.setAttribute('aria-label', 'Porsi lot yang dijatah');
                outcome.append(progress);
            }
            flowText(outcome, 'Nilai penjatahan', s.allotmentValue);
            flowText(outcome, 'Dana kembali', s.refundMoney);
        }
        panel.append(outcome);
        appendIpoTimeline(panel, s);

        if (s.canCancel) {
            const cancelBtn = node('button', 'btn-primary', 'Batalkan Pemesanan (Refund Dana)');
            cancelBtn.style.cssText = 'background: rgba(239,68,68,0.18); border: 1px solid var(--negative); color: var(--negative); margin-bottom: 10px; width: 100%; min-height: 48px;';
            cancelBtn.onclick = () => {
                if (confirm(`Batalkan pemesanan IPO ${s.ticker} (${s.orderedLots} lot)? Dana tertahan ${s.reservedMoney} akan langsung cair kembali ke kas pribadi.`)) {
                    cancelBtn.disabled = true;
                    try {
                        const cRes = JSON.parse(bridge.cancelIpoSubscription(s.id));
                        if (cRes.success) {
                            refreshSnapshot();
                            showGameToast('success', 'Pemesanan Dibatalkan', `Dana ${s.reservedMoney} telah dikembalikan ke kas pribadi.`);
                            closeFlow();
                            if (!returnTo) openIpoCenter(s.id);
                        } else {
                            alert(cRes.message || 'Gagal membatalkan');
                            cancelBtn.disabled = false;
                        }
                    } catch(err) {
                        alert(err.message);
                        cancelBtn.disabled = false;
                    }
                }
            };
            panel.append(cancelBtn);
        }

        const backBtn = node('button', 'btn-secondary', 'Kembali ke Daftar e-IPO');
        backBtn.style.cssText = 'width: 100%; min-height: 48px;';
        backBtn.onclick = () => { closeFlow(); if (!returnTo) openIpoCenter(); };
        panel.append(backBtn);
    }

    function openIpoOfferingDetail(ipo) {
        const panel = showFlow(ipo.ticker);
        panel.classList.add('ipo-offering-detail');
        panel.append(createIssuerLogo(ipo), node('h2', '', ipo.companyName), node('p', 'ipo-offering-price', ipo.offeringPrice));
        appendIpoTimeline(panel, ipo);

        // UI18: 4 Tab Informasi e-IPO (Profil, Keuangan, Risiko, Rencana IPO)
        const ipoTabNav = document.createElement('div');
        ipoTabNav.style.cssText = 'display:flex; gap:6px; margin:14px 0 10px; overflow-x:auto; padding-bottom:4px;';
        const ipoTabs = [
            { id: 'profil', label: 'Profil Perusahaan' },
            { id: 'keuangan', label: 'Keuangan' },
            { id: 'risiko', label: 'Faktor Risiko' },
            { id: 'rencana', label: 'Rencana Dana' }
        ];
        const ipoTabContent = document.createElement('div');
        ipoTabContent.className = 'card';
        ipoTabContent.style.marginBottom = '12px';

        function renderIpoTab(tabId) {
            ipoTabNav.querySelectorAll('.subtab-pill').forEach(btn => {
                const isActive = btn.dataset.tabId === tabId;
                btn.classList.toggle('active', isActive);
                btn.setAttribute('aria-pressed', String(isActive));
            });
            ipoTabContent.replaceChildren();
            if (tabId === 'profil') {
                flowText(ipoTabContent, 'Nama Emiten', ipo.companyName);
                flowText(ipoTabContent, 'Sektor Bisnis', ipo.sector);
                flowText(ipoTabContent, 'Penjamin Emisi (Underwriter)', ipo.underwriter);
                flowText(ipoTabContent, 'Saham Ditawarkan', ipo.sharesOffered == null ? null : `${Number(ipo.sharesOffered).toLocaleString('id-ID')} lembar`);
                flowText(ipoTabContent, 'Porsi Saham Publik', ipo.publicPortion);
            } else if (tabId === 'keuangan') {
                flowText(ipoTabContent, 'Laporan Keuangan', 'Ringkasan prospektus awal penawaran umum.');
                flowText(ipoTabContent, 'Aset Sebelum IPO', formatMoney(ipo.totalAssets, ipo.currency));
                flowText(ipoTabContent, 'Liabilitas Sebelum IPO', formatMoney(ipo.totalLiabilities, ipo.currency));
                flowText(ipoTabContent, 'Laba Bersih Terakhir', formatMoney(ipo.netProfit, ipo.currency));
            } else if (tabId === 'risiko') {
                flowText(ipoTabContent, 'Risiko Pasar & Bisnis', 'Fluktuasi harga saham, siklus makroekonomi, dan likuiditas perdagangan perdana bursa.');
                flowText(ipoTabContent, 'Kebijakan Stabilisasi', ipo.stabilizationPolicy);
            } else if (tabId === 'rencana') {
                flowText(ipoTabContent, 'Alokasi Dana IPO', ipo.useOfProceeds);
            }
        }

        ipoTabs.forEach((t, i) => {
            const btn = node('button', `subtab-pill ${i === 0 ? 'active' : ''}`, t.label);
            btn.type = 'button';
            btn.dataset.tabId = t.id;
            btn.setAttribute('aria-pressed', String(i === 0));
            btn.onclick = () => renderIpoTab(t.id);
            ipoTabNav.appendChild(btn);
        });
        panel.append(ipoTabNav, ipoTabContent);
        renderIpoTab('profil');
        try {
            const subscriptions = bridge.getMyIpoSubscriptions ? JSON.parse(bridge.getMyIpoSubscriptions()) : [];
            subscriptions.filter(sub => sub.ipoId === ipo.id).forEach(sub => {
                flowButton(panel, `${sub.orderedLots} lot · ${sub.statusLabel || sub.status}`, () => openIpoSubscriptionDetail(sub));
            });
        } catch (error) { flowText(panel, 'Pesanan gagal dimuat', error.message); }
        if (ipo.isUpcoming && bridge.toggleIpoWatch) {
            const watch = flowButton(panel, ipo.isWatched ? 'Dipantau' : 'Pantau', () => {
                try {
                    const result = JSON.parse(bridge.toggleIpoWatch(ipo.id));
                    if (!result.success) throw new Error(result.message || 'Pantauan gagal disimpan');
                    ipo.isWatched = result.isWatched;
                    watch.textContent = ipo.isWatched ? 'Dipantau' : 'Pantau';
                    watch.setAttribute('aria-pressed', String(ipo.isWatched));
                } catch (error) { showGameToast('warning', 'Pantauan', error.message); }
            });
            watch.setAttribute('aria-pressed', String(Boolean(ipo.isWatched)));
        } else if (ipo.canSubscribe && !ipo.isAllotted) {
            flowButton(panel, 'Pesan IPO', () => openIpoOrderModal(ipo));
        } else if (ipo.isListed) {
            flowButton(panel, 'Lihat saham', () => {
                try {
                    const stocks = JSON.parse(bridge.getInstruments(ipo.ticker, ipo.currency === 'USD' ? 'US' : 'IDX', null, false));
                    const stock = stocks.find(item => item.ticker === ipo.ticker);
                    if (!stock) throw new Error('Saham belum tersedia');
                    openInstrumentDetail(stock);
                } catch (error) { showGameToast('warning', 'Saham', error.message); }
            });
        }
    }

    function openIpoOrderModal(ipo) {
        if (deferViewRead(openIpoOrderModal, ...arguments)) return;
        const panel = showFlow(`Pesan e-IPO · ${ipo.ticker}`);
        
        const card = node('section', 'card');
        card.style.cssText = 'padding: 16px; margin-bottom: 14px;';
        
        const header = node('div');
        header.style.cssText = 'display: flex; align-items: center; gap: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 10px;';
        header.innerHTML = `
            <span class="ipo-issuer-logo"></span>
            <div>
                <strong style="font-size: 1.1rem; color: #FFF;">${ipo.ticker}</strong>
                <p style="margin: 2px 0 0 0; font-size: 0.8rem; color: var(--text-muted);">${ipo.companyName}</p>
            </div>
        `;
        card.append(header);

        flowText(card, 'Harga Penawaran', `${ipo.offeringPrice} (1 lot = ${ipo.lotSize} lembar)`);
        flowText(card, 'Total Saham Ditawarkan', `${Number(ipo.sharesOffered).toLocaleString('id-ID')} lembar`);
        flowText(card, 'Jadwal Listing Bursa', ipo.listingDate);
        card.querySelector('.ipo-issuer-logo').append(createIssuerLogo(ipo));
        panel.append(card);

        const formCard = node('section', 'card');
        formCard.style.cssText = 'padding: 16px; margin-bottom: 14px;';
        formCard.append(node('h3', 'card-title', 'Formulir Pemesanan Lot'));

        const lotLabel = node('label', '', 'Jumlah lot yang dipesan');
        lotLabel.style.cssText = 'font-size: 0.85rem; color: var(--text-secondary); margin-bottom: 4px; display: block;';
        
        const lotInput = node('input', 'input-field');
        lotInput.id = 'ipo-order-lots';
        lotLabel.htmlFor = lotInput.id;
        lotInput.setAttribute('aria-label', `Jumlah lot pemesanan IPO ${ipo.ticker}`);
        lotInput.type = 'number';
        lotInput.min = '1';
        lotInput.value = '10';
        lotInput.style.marginBottom = '10px';

        const estBox = node('div');
        estBox.style.cssText = 'background: rgba(0,0,0,0.3); padding: 10px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 0.82rem;';
        
        const rawP = parseCleanPrice(ipo.offeringPriceRaw || ipo.offeringPrice);
        const updateEst = () => {
            const lots = Math.max(1, parseInt(lotInput.value) || 1);
            const total = lots * ipo.lotSize * rawP;
            estBox.innerHTML = `Perkiraan Dana Tertahan: <strong style="color:var(--gold);">${formatMoney(total, ipo.currency)}</strong><br><small style="color:var(--text-muted);">Dana tertahan dikembalikan (refund) jika penjatahan mengalami scale back.</small>`;
        };
        lotInput.oninput = updateEst;
        updateEst();

        const errText = node('p');
        errText.setAttribute('role', 'alert');
        errText.style.cssText = 'color: var(--negative); font-size: 0.8rem; margin: 4px 0 10px 0;';

        const submitBtn = node('button', 'btn-primary', 'Konfirmasi Pesan Saham e-IPO');
        submitBtn.style.cssText = 'width: 100%; min-height: 48px;';
        submitBtn.onclick = () => {
            const lots = Number(lotInput.value);
            if (!Number.isSafeInteger(lots) || lots <= 0) {
                errText.textContent = 'Jumlah lot harus berupa bilangan bulat positif (minimal 1 lot).';
                return;
            }
            submitBtn.disabled = true;
            submitBtn.textContent = 'Memproses pemesanan...';
            try {
                const reqId = 'REQ-IPO-' + Date.now();
                const res = JSON.parse(bridge.orderIpo(JSON.stringify({ ipoId: ipo.id, lots, requestId: reqId })));
                if (!res.success) throw new Error(res.message);
                refreshSnapshot();
                showGameToast('success', 'Pemesanan Berhasil', `Pemesanan ${lots} lot ${ipo.ticker} berhasil dicatat.`);
                closeFlow();
                openIpoCenter(res.subscriptionId);
            } catch(e) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Konfirmasi Pesan Saham e-IPO';
                errText.textContent = 'Pemesanan gagal: ' + e.message;
            }
        };

        formCard.append(lotLabel, lotInput, estBox, errText, submitBtn);
        panel.append(formCard);
    }

    function openIpoCenter(highlightSubscriptionId) {
        const panel = showFlow('e-IPO');
        if (clockSyncRunning) {
            flowText(panel, 'IPO', 'Menyelaraskan progres…');
            clockSyncPromise.then(() => { if (panel.isConnected) openIpoCenter(highlightSubscriptionId); })
                .catch(error => { if (panel.isConnected) flowText(panel, 'Belum terselaraskan', error.message); });
            return;
        }
        const sectionBar = node('div', 'filter-chips');
        sectionBar.setAttribute('role', 'group');
        sectionBar.setAttribute('aria-label', 'Bagian e-IPO');
        const offersButton = node('button', 'subtab-pill', 'Penawaran');
        const historyButton = node('button', 'subtab-pill', 'Riwayat IPO');
        const offersPanel = node('div');
        const historyPanel = node('div');
        const showSection = showHistory => {
            offersPanel.hidden = showHistory;
            historyPanel.hidden = !showHistory;
            offersButton.classList.toggle('active', !showHistory);
            historyButton.classList.toggle('active', showHistory);
            offersButton.setAttribute('aria-pressed', String(!showHistory));
            historyButton.setAttribute('aria-pressed', String(showHistory));
        };
        offersButton.type = historyButton.type = 'button';
        offersButton.style.minHeight = historyButton.style.minHeight = '48px';
        offersButton.onclick = () => showSection(false);
        historyButton.onclick = () => showSection(true);
        sectionBar.append(offersButton, historyButton);
        panel.append(sectionBar, offersPanel, historyPanel);
        showSection(Boolean(highlightSubscriptionId));

        if (bridge.getMyIpoSubscriptions) {
            try {
                const subs = JSON.parse(bridge.getMyIpoSubscriptions() || '[]');
                if (subs && subs.length) {
                    const mySection = node('section', 'card');
                    mySection.style.cssText = 'margin-bottom:18px; border-left:4px solid var(--teal); padding:14px 16px;';
                    mySection.append(node('h2', 'card-title', 'Pesanan IPO Saya'));
                    subs.forEach(s => {
                        const row = node('button', 'card ipo-order-card');
                        row.type = 'button';
                        if (s.id === highlightSubscriptionId) row.dataset.latestSubscription = 'true';
                        row.setAttribute('aria-label', 'Lihat pesanan ' + s.ticker);
                        row.style.cssText = 'display:flex; width:100%; justify-content:space-between; align-items:center; gap:12px; padding:12px 14px; border:1px solid var(--border); border-radius:10px; margin-bottom:8px; background:var(--surface-raised); color:inherit; font:inherit; text-align:left; cursor:pointer; box-sizing:border-box;';
                        const isCancelled = s.status === 'CANCELLED';
                        const isAllotted = s.status === 'ALLOTTED';
                        const statusColor = isCancelled ? 'var(--negative)' : isAllotted ? 'var(--positive)' : 'var(--border-focus)';
                        
                        row.innerHTML = `
                            <div style="min-width:0; flex:1;">
                                <strong style="font-size:0.95rem; color:#FFF; display:block; overflow-wrap:break-word;">${s.ticker} · ${s.orderedLots} lot</strong>
                                <p style="font-size:0.75rem; color:var(--text-muted); margin:3px 0 0 0;">Tertahan: ${s.heldMoney} · <span style="color:${statusColor}; font-weight:700;">${s.statusLabel || s.status}</span></p>
                            </div>
                            <span style="font-size:0.78rem; font-weight:700; padding:6px 12px; color:var(--teal); border:1px solid var(--teal); border-radius:8px; white-space:nowrap; flex-shrink:0;">Detail ↗</span>
                        `;
                        row.onclick = () => openIpoSubscriptionDetail(s, () => openIpoCenter(s.id));
                        mySection.append(row);
                    });
                    historyPanel.append(mySection);
                    playUiAccent(mySection.querySelector('[data-latest-subscription]'), '--warning');
                } else emptyState(historyPanel, 'Belum ada riwayat IPO', 'Pesanan IPO kamu akan tampil di sini.');
            } catch (e) {
                flowText(historyPanel, 'Gagal memuat riwayat IPO', e.message);
            }
        } else {
            flowText(historyPanel, 'Riwayat IPO', 'Pesanan IPO belum dapat dimuat.');
        }

        // 3. Section Header & 3 Filter Pills: Ongoing, Upcoming, Past (Sesuai gambar beranda_e_ipo_0af308.webp)
        const listHeader = node('div');
        listHeader.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;';
        listHeader.innerHTML = `
            <div style="display:flex; align-items:center; gap:6px;">
                <h2 style="font-size:1.05rem; font-weight:700; color:#FFF; margin:0;">List Saham e-IPO</h2>
                <span title="Daftar saham penawaran umum perdana" style="color:var(--text-muted); font-size:0.85rem; cursor:help;">ⓘ</span>
            </div>
        `;
        offersPanel.append(listHeader);

        const filterBar = node('div', 'filter-chips-bar ipo-filters');
        filterBar.style.cssText = 'display:flex; gap:8px; margin-bottom:14px; overflow-x:auto; padding-bottom:4px;';
        
        let activeIpoFilter = 'ongoing';
        const filterBtns = [
            { key: 'ongoing', label: 'Ongoing' },
            { key: 'upcoming', label: 'Upcoming' },
            { key: 'past', label: 'Past' }
        ];

        const cardsContainer = node('div', 'ipo-cards-container');

        const renderIpoList = () => {
            cardsContainer.replaceChildren();
            if (!bridge.getIpoOfferings) {
                flowText(cardsContainer, 'IPO', 'Penawaran IPO belum dapat dimuat.');
                return;
            }
            try {
                const ipos = JSON.parse(bridge.getIpoOfferings());
                if (!ipos.length) {
                    emptyState(cardsContainer, 'Belum Ada Penawaran', 'Saat ini belum ada data e-IPO di katalog.');
                    return;
                }

                const filtered = ipos.filter(ipo => {
                    if (activeIpoFilter === 'past') return ipo.isListed;
                    if (activeIpoFilter === 'upcoming') return !ipo.isAllotted && ipo.isUpcoming;
                    // Default Ongoing: penawaran yang sedang dibuka
                    return !ipo.isUpcoming && !ipo.isListed;
                });

                if (!filtered.length) {
                    emptyState(cardsContainer, 'Tidak Ada Saham', `Tidak ada saham IPO pada kategori ${activeIpoFilter.toUpperCase()}.`);
                    return;
                }

                filtered.forEach(ipo => {
                    const card = node('button', 'stockbit-ipo-card');
                    card.type = 'button';
                    card.setAttribute('aria-label', 'Buka IPO ' + ipo.ticker);
                    card.style.cssText = 'background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:14px 16px; margin-bottom:12px; cursor:pointer; transition:transform 150ms ease, border-color 150ms ease;';
                    card.onclick = () => openIpoOfferingDetail(ipo);
                    card.style.width = '100%';
                    card.style.textAlign = 'left';
                    card.style.font = 'inherit';

                    const stageText = ipo.isListed ? 'Tercatat' : ipo.isDistributed ? 'Saham didistribusikan'
                        : ipo.isAllotted ? 'Terjatah' : ipo.canSubscribe ? 'Penawaran umum'
                        : ipo.isUpcoming ? 'Segera dibuka' : 'Menunggu penjatahan';
                    const stageColor = ipo.isListed ? 'var(--teal)' : 'var(--border-focus)';
                    const dateText = (ipo.offeringStartDate && ipo.listingDate) 
                        ? `${ipo.offeringStartDate.slice(5)} - ${ipo.listingDate.slice(5)}` 
                        : (ipo.listingDate || 'Listing');

                    card.innerHTML = `
                        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                            <div style="display:flex; align-items:center; gap:12px; min-width:0;">
                                <span class="ipo-issuer-logo"></span>
                                <div style="min-width:0;">
                                    <strong style="font-size:1.05rem; color:#FFF; display:block;">${ipo.ticker}</strong>
                                    <span style="font-size:0.75rem; color:var(--text-muted); display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${ipo.companyName}</span>
                                </div>
                            </div>
                            <strong style="font-size:1rem; color:#FFF; font-weight:700; white-space:nowrap; margin-left:8px;">${ipo.offeringPrice}</strong>
                        </div>
                        <div style="border-top:1px solid var(--border); padding-top:8px; display:flex; justify-content:space-between; align-items:center; font-size:0.75rem;">
                            <span style="color:${stageColor}; font-weight:700; display:flex; align-items:center; gap:4px;">● ${stageText}</span>
                            <span style="color:var(--text-muted);">${dateText}</span>
                        </div>
                    `;
                    card.querySelector('.ipo-issuer-logo').append(createIssuerLogo(ipo));
                    cardsContainer.append(card);
                });
            } catch (err) {
                flowText(cardsContainer, 'Gagal memuat IPO', err.message);
            }
        };

        filterBtns.forEach(f => {
            const btn = node('button', 'subtab-pill' + (f.key === activeIpoFilter ? ' active' : ''), f.label);
            btn.style.cssText = 'padding:6px 16px; font-size:0.82rem; font-weight:700; border-radius:20px;';
            btn.onclick = () => {
                filterBar.querySelectorAll('button').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                activeIpoFilter = f.key;
                renderIpoList();
            };
            filterBar.append(btn);
        });

        offersPanel.append(filterBar, cardsContainer);
        renderIpoList();
    }

    function openMultiAssets() {
        if (deferViewRead(openMultiAssets, ...arguments)) return;
        const panel = showFlow('Katalog Multi-Aset');
        flowText(panel, 'Informasi', 'Diversifikasi kas portofolio Anda ke instrumen Obligasi Negara, Emas Murni, Bitcoin, dan Ethereum.');

        if (!bridge.getMultiAssets) {
            flowText(panel, 'Multi-aset', 'Katalog multi-aset belum dapat dimuat.'); return;
        }

        try {
            const data = JSON.parse(bridge.getMultiAssets());

            const bondSection = document.createElement('section');
            bondSection.className = 'card';
            const bondTitle = document.createElement('h2');
            bondTitle.className = 'card-title';
            bondTitle.textContent = 'Obligasi negara (Fixed Income)';
            bondSection.append(bondTitle);

            if (!data.bonds || !data.bonds.length) {
                flowText(bondSection, 'Obligasi', 'Belum ada seri obligasi terdaftar.');
            } else {
                data.bonds.forEach(b => {
                    const card = document.createElement('article');
                    card.className = 'card';
                    card.style.cssText = 'background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:16px; margin-bottom:12px;';
                    const h = document.createElement('h3');
                    h.innerHTML = `<span style="font-size:1.1rem; color:#FFF; font-weight:700;">${b.ticker}</span> <span class="m-tag pos" style="font-size:0.68rem; margin-left:6px;">Fixed Income</span><br><small style="color:var(--text-muted); font-size:0.8rem;">${b.name}</small>`;
                    card.append(h);

                    const grid = node('div');
                    grid.style.cssText = 'display:grid; grid-template-columns:1fr 1fr; gap:8px; margin:12px 0; background:rgba(0,0,0,0.25); padding:10px 12px; border-radius:8px; font-size:0.8rem;';
                    grid.innerHTML = `
                        <div><small style="color:var(--text-muted);">Nilai Par</small><br><strong style="color:var(--text);">${b.parValue} (${b.currency})</strong></div>
                        <div><small style="color:var(--text-muted);">Kupon Tahunan</small><br><strong style="color:var(--gold);">${(Number(b.couponRateAnnual) * 100).toFixed(3)}% p.a.</strong></div>
                        <div><small style="color:var(--text-muted);">Harga Bersih (Clean)</small><br><strong style="color:var(--text);">${b.cleanPrice}</strong></div>
                        <div><small style="color:var(--text-muted);">Jatuh Tempo</small><br><strong style="color:var(--text);">${b.maturityDate}</strong></div>
                    `;
                    card.append(grid);
                    flowText(card, 'Kepemilikan portofolio', `${b.quantity} unit (Nilai pasar: ${b.marketValue})`);
                    const cleanNote = b.note ? b.note.replace(/Fee\s*0[.,]1%?\s*·?\s*/gi, '').trim() : 'Kupon berjalan sesuai masa kepemilikan';
                    flowText(card, 'Status perdagangan', `${b.status} · Biaya transaksi: 0,1% · ${cleanNote || 'Kupon berjalan sesuai masa kepemilikan'}`);
                    
                    const btnRow = node('div');
                    btnRow.style.cssText = 'display:flex; gap:10px; margin-top:12px;';
                    const buyBtn = node('button', 'btn-primary', 'Beli Obligasi');
                    buyBtn.style.cssText = 'flex:1; min-height:44px;';
                    buyBtn.onclick = () => openMultiAssetOrder(b, true);
                    const sellBtn = node('button', 'btn-secondary', 'Jual Obligasi');
                    sellBtn.style.cssText = 'flex:1; min-height:44px;';
                    sellBtn.onclick = () => openMultiAssetOrder(b, false);
                    btnRow.append(buyBtn, sellBtn);
                    card.append(btnRow);
                    bondSection.append(card);
                });
            }
            panel.append(bondSection);

            const commSection = document.createElement('section');
            commSection.className = 'card';
            const commTitle = document.createElement('h2');
            commTitle.className = 'card-title';
            commTitle.textContent = 'Komoditas Fisik & Aset Kripto (Gold, BTC, ETH)';
            commSection.append(commTitle);

            if (!data.commodities || !data.commodities.length) {
                flowText(commSection, 'Komoditas & Kripto', 'Belum ada aset terdaftar.');
            } else {
                data.commodities.forEach(c => {
                    const card = document.createElement('article');
                    card.className = 'card';
                    const h = document.createElement('h3');
                    h.textContent = `${c.ticker} · ${c.name}`;
                    card.append(h);
                    flowText(card, 'Harga spot per unit', `${c.spotPrice} / ${c.unit}`);
                    flowText(card, 'Kepemilikan portofolio', `${c.quantity} unit (Nilai pasar: ${c.marketValue})`);
                    flowText(card, 'Unit', `Kepemilikan ${c.name || c.ticker} dalam game, tanpa pengiriman fisik.`);
                    flowText(card, 'Status perdagangan', `${c.status} · ${c.note}`);
                    flowButton(card, `Beli ${c.ticker || 'Aset'}`, () => openMultiAssetOrder(c, true));
                    flowButton(card, `Jual ${c.ticker || 'Aset'}`, () => openMultiAssetOrder(c, false));
                    commSection.append(card);
                });
            }
            panel.append(commSection);

            // 3. Deposito Berjangka Perbankan (R10)
            const depSection = document.createElement('section');
            depSection.className = 'card';
            const depTitle = document.createElement('h2');
            depTitle.className = 'card-title';
            depTitle.textContent = 'Deposito Berjangka Perbankan (Time Deposit)';
            depSection.append(depTitle);

            if (bridge.getTimeDepositProducts) {
                try {
                    const products = JSON.parse(bridge.getTimeDepositProducts());
                    const activeDeps = bridge.getActiveTimeDeposits ? JSON.parse(bridge.getActiveTimeDeposits()) : [];

                    // Rincian Deposito Aktif
                    if (activeDeps.length > 0) {
                        const hActive = document.createElement('h3');
                        hActive.className = 'card-title';
                        hActive.textContent = `Deposito Aktif (${activeDeps.length} Penempatan)`;
                        depSection.append(hActive);

                        activeDeps.forEach(d => {
                            const dCard = document.createElement('article');
                            dCard.className = 'card';
                            flowText(dCard, 'Bank penerbit', d.bankName);
                            flowText(dCard, 'Nominal pokok', d.principal);
                            flowText(dCard, 'Suku bunga p.a.', d.annualInterestRate);
                            flowText(dCard, 'Tenor', `${d.tenorSessions || d.tenorDays} sesi`);
                            flowText(dCard, 'Bunga berjalan (Accrued)', d.accruedInterest);
                            flowText(dCard, 'Status', d.isMatured ? 'SUDAH JATUH TEMPO (Bunga Penuh)' : 'Sedang Berjalan');

                            const btnWithdraw = document.createElement('button');
                            btnWithdraw.className = d.isMatured ? 'btn-primary' : 'btn-secondary';
                            btnWithdraw.style.marginTop = '6px';
                            btnWithdraw.textContent = d.isMatured ? 'Cairkan Pokok & Bunga' : 'Tarik Dini (Seluruh bunga hangus)';
                            btnWithdraw.onclick = async () => {
                                if (!d.isMatured && !confirm('Jika dicairkan sebelum jatuh tempo, seluruh bunga yang sudah terakru hangus. Pokok deposito tetap kembali. Lanjutkan penarikan?')) return;
                                btnWithdraw.disabled = true;
                                try {
                                    if (clockSyncRunning) await clockSyncPromise;
                                    const res = JSON.parse(bridge.withdrawTimeDeposit(JSON.stringify({ depositId: d.id })));
                                    if (res.success) {
                                        alert('Pencairan deposito berhasil diproses ke saldo kas IDR Anda.');
                                        refreshSnapshot();
                                        openMultiAssets();
                                    } else {
                                        alert('Gagal mencairkan: ' + res.message);
                                    }
                                } catch (err) { alert('Galat penarikan: ' + err.message); }
                                finally { btnWithdraw.disabled = false; }
                            };
                            dCard.append(btnWithdraw);
                            depSection.append(dCard);
                        });
                    }

                    // Pilihan Produk Penempatan Baru
                    const hProd = document.createElement('h3');
                    hProd.className = 'card-title';
                    hProd.textContent = 'Pilihan Produk Deposito Bank';
                    depSection.append(hProd);

                    products.forEach(p => {
                        const pCard = document.createElement('article');
                        pCard.className = 'card';
                        pCard.style.marginBottom = '8px';
                        const h = document.createElement('h4');
                        h.style.margin = '0 0 6px';
                        h.textContent = `${p.bankName} (${p.tenorDays} Hari)`;
                        pCard.append(h);
                        flowText(pCard, 'Suku bunga tahunan', p.annualInterestRate + ' p.a.');
                        flowText(pCard, 'Minimal penempatan', p.minPlacement);

                        const formBox = document.createElement('div');
                        formBox.className = 'filter-chips';

                        const amtInput = document.createElement('input');
                        amtInput.type = 'number';
                        amtInput.className = 'input-field';
                        amtInput.placeholder = 'Nominal IDR';
                        amtInput.setAttribute('aria-label', `Nominal penempatan ${p.bankName}, ${p.tenorDays} hari, dalam IDR`);
                        amtInput.value = '10000000';

                        const openBtn = document.createElement('button');
                        openBtn.className = 'btn-primary';
                        openBtn.style.padding = '6px 14px';
                        openBtn.textContent = 'Buka Deposito';
                        openBtn.onclick = () => {
                            const val = parseFloat(amtInput.value);
                            if (isNaN(val) || val <= 0) { alert('Nominal penempatan tidak sah'); return; }
                            try {
                                const res = JSON.parse(bridge.openTimeDeposit(JSON.stringify({ productId: p.id, amount: String(val) })));
                                if (res.success) {
                                    alert(`Berhasil membuka deposito di ${p.bankName} sebesar Rp ${val.toLocaleString('id-ID')}!`);
                                    refreshSnapshot();
                                    openMultiAssets();
                                } else {
                                    alert('Gagal membuka deposito: ' + (res.message || 'Periksa saldo kas Anda'));
                                }
                            } catch(err) { alert('Galat penempatan: ' + err.message); }
                        };

                        formBox.append(amtInput, openBtn);
                        pCard.append(formBox);
                        depSection.append(pCard);
                    });

                } catch (e) {
                    flowText(depSection, 'Deposito', 'Layanan deposito belum terhubung: ' + e.message);
                }
            }
            panel.append(depSection);

        } catch (e) { flowText(panel, 'Gagal memuat katalog multi-aset', e.message); }
    }

    function openFundBuilder(highlightPlanId) {
        const panel = showFlow('Fund Builder & alokasi portofolio');
        flowText(panel, 'Konsep', 'Rancang portofolio terdiversifikasi. Menyimpan alokasi target tanpa mutasi saldo fisik. Eksekusi rebalancing menerbitkan order penyeimbang secara atomik.');

        if (!bridge.getFundPlans || !bridge.saveFundPlan) {
            flowText(panel, 'Fund Builder', 'Rencana alokasi belum dapat dimuat.'); return;
        }

        try {
            const formSection = document.createElement('section');
            formSection.className = 'card';
            const formTitle = document.createElement('h2');
            formTitle.className = 'card-title';
            formTitle.textContent = 'Buat rencana alokasi baru';
            formSection.append(formTitle);

            const nameLabel = document.createElement('label');
            nameLabel.htmlFor = 'fund-plan-name';
            nameLabel.textContent = 'Nama rencana alokasi';
            const nameInput = document.createElement('input');
            nameInput.id = 'fund-plan-name';
            nameInput.type = 'text';
            nameInput.value = 'Portofolio Seimbang BBCA/BMRI';
            nameInput.className = 'input-field';

            const bbcaLabel = document.createElement('label');
            bbcaLabel.htmlFor = 'fund-weight-bbca';
            bbcaLabel.textContent = 'Bobot target BBCA (%)';
            const bbcaInput = document.createElement('input');
            bbcaInput.id = 'fund-weight-bbca';
            bbcaInput.type = 'number';
            bbcaInput.min = '0';
            bbcaInput.max = '100';
            bbcaInput.value = '40';
            bbcaInput.className = 'input-field';

            const bmriLabel = document.createElement('label');
            bmriLabel.htmlFor = 'fund-weight-bmri';
            bmriLabel.textContent = 'Bobot target BMRI (%)';
            const bmriInput = document.createElement('input');
            bmriInput.id = 'fund-weight-bmri';
            bmriInput.type = 'number';
            bmriInput.min = '0';
            bmriInput.max = '100';
            bmriInput.value = '30';
            bmriInput.className = 'input-field';

            const cashLabel = document.createElement('label');
            cashLabel.htmlFor = 'fund-weight-cash';
            cashLabel.textContent = 'Cadangan kas (%)';
            const cashInput = document.createElement('input');
            cashInput.id = 'fund-weight-cash';
            cashInput.type = 'number';
            cashInput.min = '0';
            cashInput.max = '100';
            cashInput.value = '30';
            cashInput.className = 'input-field';

            const totalStatus = document.createElement('p');
            totalStatus.style.fontWeight = 'bold';
            totalStatus.textContent = 'Total bobot: 100%';

            function updateTotal() {
                const total = Number(bbcaInput.value || 0) + Number(bmriInput.value || 0) + Number(cashInput.value || 0);
                totalStatus.textContent = `Total bobot: ${total}% · ${total === 100 ? 'Sesuai' : 'Harus tepat 100%'}`;
                totalStatus.style.color = total === 100 ? 'var(--positive)' : 'var(--negative)';
            }
            bbcaInput.addEventListener('input', updateTotal);
            bmriInput.addEventListener('input', updateTotal);
            cashInput.addEventListener('input', updateTotal);

            const saveAlert = document.createElement('p');
            saveAlert.setAttribute('role', 'alert');

            const saveBtn = document.createElement('button');
            saveBtn.className = 'btn-primary';
            saveBtn.textContent = 'Simpan rencana alokasi';
            saveBtn.onclick = () => {
                const bbcaW = Number(bbcaInput.value || 0) / 100;
                const bmriW = Number(bmriInput.value || 0) / 100;
                const cashW = Number(cashInput.value || 0) / 100;
                const total = bbcaW + bmriW + cashW;
                if (Math.abs(total - 1.0) > 0.001) {
                    saveAlert.textContent = 'Total bobot harus tepat 100%.';
                    saveAlert.style.color = 'var(--negative)';
                    return;
                }
                try {
                    const planId = 'PLAN-' + Date.now();
                    const payload = {
                        planId,
                        name: nameInput.value.trim() || 'Rencana Alokasi',
                        cashWeight: cashW,
                        weights: { 'IDX:BBCA': bbcaW, 'IDX:BMRI': bmriW }
                    };
                    const res = JSON.parse(bridge.saveFundPlan(JSON.stringify(payload)));
                    if (!res.success) throw new Error(res.message);
                    openFundBuilder(planId);
                } catch (err) {
                    saveAlert.textContent = 'Gagal menyimpan rencana: ' + err.message;
                    saveAlert.style.color = 'var(--negative)';
                }
            };

            formSection.append(nameLabel, nameInput, bbcaLabel, bbcaInput, bmriLabel, bmriInput, cashLabel, cashInput, totalStatus, saveAlert, saveBtn);
            panel.append(formSection);

            const plansSection = document.createElement('section');
            plansSection.className = 'card';
            const plansTitle = document.createElement('h2');
            plansTitle.className = 'card-title';
            plansTitle.textContent = 'Rencana tersimpan';
            plansSection.append(plansTitle);

            const plans = JSON.parse(bridge.getFundPlans());
            if (!plans.length) {
                flowText(plansSection, 'Rencana', 'Belum ada rencana alokasi tersimpan.');
            } else {
                plans.forEach(p => {
                    const card = document.createElement('article');
                    card.className = 'card';
                    card.dataset.planId = p.id;
                    const h = document.createElement('h3');
                    h.textContent = `${p.name} (${p.id})`;
                    card.append(h);
                    flowText(card, 'Status rencana', p.status);
                    flowText(card, 'Cadangan kas', `${(p.cashWeight * 100).toFixed(0)}%`);
                    const wText = Object.entries(p.weights).map(([k, v]) => `${k}: ${(v * 100).toFixed(0)}%`).join(' | ');
                    flowText(card, 'Alokasi instrumen', wText || 'Tidak ada instrumen');

                    if (bridge.executeFundRebalance) {
                        const rebalBtn = document.createElement('button');
                        rebalBtn.className = 'btn-secondary';
                        rebalBtn.style.marginTop = '8px';
                        rebalBtn.textContent = 'Tinjau & eksekusi rebalancing';
                        const rebalResult = document.createElement('p');
                        rebalResult.setAttribute('role', 'status');

                        rebalBtn.onclick = () => {
                            try {
                                const res = JSON.parse(bridge.executeFundRebalance(p.id));
                                if (!res.success) throw new Error(res.message);
                                rebalResult.textContent = `${res.message} · Status rencana: ${res.planStatus}`;
                                rebalResult.style.color = 'var(--positive)';
                                playUiAccent(rebalResult);
                                refreshSnapshot();
                            } catch (err) {
                                rebalResult.textContent = 'Eksekusi gagal: ' + err.message;
                                rebalResult.style.color = 'var(--negative)';
                            }
                        };
                        card.append(rebalBtn, rebalResult);
                    }
                    plansSection.append(card);
                });
            }
            panel.append(plansSection);
            if (typeof highlightPlanId === 'string') {
                playUiAccent(plansSection.querySelector(`[data-plan-id="${CSS.escape(highlightPlanId)}"]`));
            }

        } catch (e) { flowText(panel, 'Gagal memuat Fund Builder', e.message); }
    }

    function openClientReports() {
        const panel = showFlow('Laporan klien & fee mandat');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Transparansi', 'Rekapitulasi akun mandat klien institusi/individu. Management fee tahunan dan performance fee dihitung terhadap High-Water Mark.');

        if (!bridge.getClientReports) {
            flowText(panel, 'Laporan klien', 'Laporan klien belum dapat dimuat.'); return;
        }

        try {
            const reports = JSON.parse(bridge.getClientReports());
            if (!reports.length) {
                const empty = node('div', 'empty-state');
                empty.append(
                    node('strong', '', 'Belum ada laporan klien'),
                    node('p', '', 'Belum ada akun mandat klien aktif yang menghasilkan rekapitulasi kinerja atau pemotongan fee berkala.')
                );
                const cta = node('button', 'btn-primary', 'Tinjau tawaran mandat');
                cta.type = 'button';
                cta.style.marginTop = '12px';
                cta.onclick = () => {
                    closeFlow();
                    switchTab('firma');
                    loadFirmaView('dana');
                };
                empty.append(cta);
                panel.append(empty);
            } else {
                reports.forEach(r => {
                    const card = document.createElement('article');
                    card.className = 'card';
                    const h = document.createElement('h3');
                    h.textContent = `${r.clientName} (${r.mandateId || r.id})`;
                    card.append(h);
                    flowText(card, 'Status akun', r.statusLabel || r.status || (r.accountActive ? 'Aktif' : 'Tawaran'));
                    flowText(card, 'Profil risiko & benchmark', `${r.riskProfile} (Benchmark: ${r.benchmark ?? 'Belum tersedia'})`);
                    flowText(card, 'Setoran modal awal', r.initialDeposit ?? 'Belum tersedia');
                    if (r.currentValue != null) flowText(card, 'Nilai dana saat ini', r.currentValue);
                    if (r.currentValue != null) flowText(card, 'Fee yang telah dibayarkan', r.feesPaid);
                    flowText(card, 'High-Water Mark (HWM)', r.highWaterMark ?? 'Belum tersedia');
                    flowText(card, 'Skor kepercayaan klien (Trust)', r.trust != null ? `${r.trust} / 100` : 'Belum tersedia');
                    flowText(card, 'Tarif management fee', r.managementFeeAnnualRate != null ? `${(Number(r.managementFeeAnnualRate) * 100).toFixed(1)}% p.a.` : 'Belum tersedia');
                    flowText(card, 'Tarif performance fee', r.performanceFeeRate != null ? `${(Number(r.performanceFeeRate) * 100).toFixed(0)}% di atas HWM` : 'Belum tersedia');
                    panel.append(card);
                });
            }
        } catch (e) { flowText(panel, 'Gagal memuat laporan klien', e.message); }
    }

    function openStressTestModal() {
        if (deferViewRead(openStressTestModal, ...arguments)) return;
        const panel = showFlow('Uji stres portofolio makro');
        flowText(panel, 'Metodologi', 'Simulasi skenario goncangan pasar ekstrem terhadap portofolio. Memproyeksikan potensi penurunan nilai, risiko margin call, dan kecukupan modal.');

        if (!bridge.getStressTestScenarios || !bridge.runStressTest) {
            flowText(panel, 'Uji stres', 'Skenario uji stres belum dapat dimuat.'); return;
        }

        try {
            const scenarios = JSON.parse(bridge.getStressTestScenarios());
            scenarios.forEach(sc => {
                const card = document.createElement('section');
                card.className = 'card';
                card.dataset.scenarioId = sc.id;
                const h = document.createElement('h2');
                h.className = 'card-title';
                h.textContent = sc.name;
                card.append(h);
                flowText(card, 'Tipe skenario', sc.type);
                flowText(card, 'Deskripsi', sc.description);

                const runBtn = document.createElement('button');
                runBtn.className = 'btn-primary';
                runBtn.style.marginTop = '8px';
                runBtn.textContent = 'Jalankan simulasi dampak';
                const resultBox = document.createElement('div');
                resultBox.style.marginTop = '8px';

                runBtn.onclick = () => {
                    try {
                        const res = JSON.parse(bridge.runStressTest(sc.id));
                        if (!res.success) throw new Error(res.message);
                        resultBox.replaceChildren();
                        flowText(resultBox, 'Nilai portofolio awal', res.baselineValue);
                        flowText(resultBox, 'Nilai proyeksi stres', res.stressedValue);
                        flowText(resultBox, 'Potensi kerugian', `${res.potentialLoss} (${res.percentageDrop})`);
                        flowText(resultBox, 'Pemicu margin call', res.wouldTriggerMarginCall ? 'Ya (rasio ekuitas jatuh di bawah batas likuidasi)' : 'Tidak (portofolio tetap solven)');
                        flowText(resultBox, 'Evaluasi risiko', res.riskAssessment);
                    } catch (err) { flowText(resultBox, 'Simulasi gagal', err.message); }
                };
                card.append(runBtn, resultBox);
                panel.append(card);
            });
        } catch (e) { flowText(panel, 'Gagal memuat skenario', e.message); }
    }

    let currentLabSandboxId = null;
    function openStrategyLabModal() {
        if (deferViewRead(openStrategyLabModal, ...arguments)) return;
        const panel=showFlow('Lab strategi & replay keputusan');
        panel.append(node('p','notice','Eksperimen memakai salinan akun terpisah. Transaksi lab tidak mengubah permainan utama.'));
        try {
            const list=bridgeResult('strategyLab',JSON.stringify({action:'list'}));
            const saved=list.sandboxes || [];
            if (currentLabSandboxId && !saved.some(item=>(typeof item === 'string' ? item : item.sandboxId) === currentLabSandboxId)) currentLabSandboxId=null;
            if (!currentLabSandboxId && saved.length) currentLabSandboxId=typeof saved[0] === 'string' ? saved[0] : saved[0].sandboxId;
            if (!currentLabSandboxId) {
                currentLabSandboxId='LAB-' + Date.now();
                bridgeResult('strategyLab',JSON.stringify({action:'create',sandboxId:currentLabSandboxId}));
            }
            const summary=node('section','card'); panel.append(summary);
            const history=node('section','card');
            const status=node('p'); status.setAttribute('role','status');
            const loadHistory=()=>{
                const data=bridgeResult('strategyLab',JSON.stringify({action:'history',sandboxId:currentLabSandboxId}));
                const state=data.state || data;
                summary.replaceChildren(node('h2','','Ringkasan lab'));
                flowText(summary,'ID lab',currentLabSandboxId);
                flowText(summary,'Kas IDR',state.cashIdr); flowText(summary,'Kas USD',state.cashUsd);
                flowText(summary,'Transaksi lab',state.simulatedTradesCount == null ? (data.decisions || []).length : state.simulatedTradesCount);
                flowText(summary,'Hasil terealisasi IDR',state.simulatedRealizedPnL ?? state.realizedNetPnLIdr);
                history.replaceChildren(node('h2','','Riwayat keputusan'));
                if (!(data.decisions || []).length) emptyState(history,'Belum ada keputusan','Transaksi percobaan akan tercatat di sini dan dapat diulang.');
                (data.decisions || []).forEach((decision,i)=>flowText(history,`${i+1}. ${decision.action} ${decision.instrumentId}`,`${decision.shares} saham × ${decision.currency} ${decision.price}`));
            };
            if (saved.length > 1) {
                const label=node('label','','Lab tersimpan');label.htmlFor='lab-saved';
                const select=node('select','input-field');select.id='lab-saved';
                saved.forEach(item=>{const id=typeof item === 'string' ? item : item.sandboxId;const option=node('option','',id);option.value=id;select.append(option);});
                select.value=currentLabSandboxId;select.onchange=()=>{currentLabSandboxId=select.value;loadHistory();};panel.append(label,select);
            }
            flowButton(panel,'Kloning akun ke lab baru',()=>{
                try { currentLabSandboxId='LAB-'+Date.now();bridgeResult('strategyLab',JSON.stringify({action:'create',sandboxId:currentLabSandboxId}));openStrategyLabModal(); }
                catch(error){status.textContent=error.message;}
            });
            const form=node('section','card'); form.append(node('h2','','Transaksi percobaan'));panel.append(form);
            const instrument=instrumentSelect(form,'Instrumen','lab-inst-select');
            const sideLabel=node('label','','Aksi');sideLabel.htmlFor='lab-side-select';
            const side=node('select','input-field');side.id='lab-side-select';
            [['BUY','Beli'],['SELL','Jual']].forEach(([value,title])=>{const option=node('option','',title);option.value=value;side.append(option);});
            const qtyLabel=node('label','','Jumlah saham');qtyLabel.htmlFor='lab-qty-input';
            const qty=node('input','input-field');qty.id='lab-qty-input';qty.type='number';qty.min='1';qty.step='1';qty.value='100';
            const priceLabel=node('label','','Harga percobaan');priceLabel.htmlFor='lab-price-input';
            const price=node('input','input-field');price.id='lab-price-input';price.type='number';price.min='0.01';price.step='any';
            const updatePrice=()=>{const stocks=JSON.parse(bridge.getInstruments('', '', null, true));const stock=stocks.find(item=>item.id===instrument.value);price.value=stock ? stock.currentPriceRaw : '';};
            instrument.onchange=updatePrice;updatePrice();
            form.append(sideLabel,side,qtyLabel,qty,priceLabel,price);
            flowButton(form,'Eksekusi transaksi lab',()=>{
                try {
                    bridgeResult('strategyLab',JSON.stringify({action:'trade',sandboxId:currentLabSandboxId,instrumentId:instrument.value,side:side.value,shares:Number(qty.value),price:price.value}));
                    status.textContent='Transaksi lab tercatat dan tersimpan.';loadHistory();
                }catch(error){status.textContent=error.message;}
            });
            flowButton(panel,'Putar ulang keputusan',()=>{
                try{const result=bridgeResult('strategyLab',JSON.stringify({action:'replay',sandboxId:currentLabSandboxId}));status.textContent=`Keputusan diputar ulang: ${result.replayed == null ? (result.decisions || []).length : result.replayed}.`;loadHistory();}
                catch(error){status.textContent=error.message;}
            });
            flowButton(panel,'Kosongkan keputusan lab',()=>{
                try{bridgeResult('strategyLab',JSON.stringify({action:'reset',sandboxId:currentLabSandboxId}));status.textContent='Lab kembali ke keadaan awal.';loadHistory();}
                catch(error){status.textContent=error.message;}
            });
            panel.append(status,history);loadHistory();
        }catch(error){flowText(panel,'Lab belum dapat dimuat',error.message);}
    }

    function openHistoricalReplayModal() {
        if (deferViewRead(openHistoricalReplayModal, ...arguments)) return;
        const panel = showFlow('Replay Historis');
        const card = node('section', 'card');
        card.append(node('h2', 'card-title', 'Mode Replay Dialihkan'));
        card.append(node('p', '', 'Fitur simulasi replay historis kini telah dipadukan sepenuhnya ke dalam Pasar Utama Realtime dengan sistem Order Book 10-tingkat dan siklus makro terpadu.'));
        panel.append(card);
        flowButton(panel, 'Kembali ke Bursa Pasar', () => {
            closeFlow();
            switchTab('pasar');
        });
    }

    function openConsolidatedWealthModal() {
        if (deferViewRead(openConsolidatedWealthModal, ...arguments)) return;
        const panel = showFlow('Kekayaan Bersih Konsolidasi');
        playUiEntrance(panel, 160, 0);

        if (!bridge.getConsolidatedWealth) {
            flowText(panel, 'Status', 'Bridge kekayaan konsolidasi belum tersedia.');
            return;
        }

        try {
            const w = JSON.parse(bridge.getConsolidatedWealth());
            if (!w.success) throw new Error(w.message || 'Gagal memuat kekayaan');

            metricCard(panel, 'TOTAL KEKAYAAN BERSIH', w.totalNetWorth, 'Aset bruto dikurangi seluruh kewajiban');
            flowButton(panel, 'Tandai tinjauan kesehatan selesai', () => {
                try {
                    const receipt = JSON.parse(bridge.reviewPortfolioHealth());
                    if (!receipt.success) throw new Error(receipt.message);
                    flowText(panel, 'Tinjauan tersimpan', 'Kekayaan dan kewajiban telah ditinjau untuk hari game ini.');
                } catch (error) { flowText(panel, 'Tinjauan belum tersimpan', error.message); }
            });

            const assetCard = document.createElement('section');
            assetCard.className = 'card';
            const aTitle = document.createElement('h2');
            aTitle.className = 'card-title';
            aTitle.textContent = `Aset Bruto (${w.grossAssets})`;
            assetCard.append(aTitle);
            flowText(assetCard, 'Kas pribadi (IDR & USD)', w.components.cash);
            flowText(assetCard, 'Portofolio saham', w.components.securities);
            flowText(assetCard, 'Reksa dana (unit NAB)', w.components.mutualFunds);
            flowText(assetCard, 'Barang koleksi & properti', w.components.collections);
            flowText(assetCard, 'Ekuitas anak usaha operasional', w.components.companiesEquity);
            panel.append(assetCard);

            const liabCard = document.createElement('section');
            liabCard.className = 'card';
            const lTitle = document.createElement('h2');
            lTitle.className = 'card-title';
            lTitle.textContent = `Total Kewajiban / Utang (${w.totalLiabilities})`;
            liabCard.append(lTitle);
            flowText(liabCard, 'Utang fasilitas margin', w.liabilities.marginDebt);
            flowText(liabCard, 'Pokok, bunga & penalti pinjaman', w.liabilities.installmentDebt);
            panel.append(liabCard);

        } catch (e) {
            flowText(panel, 'Gagal memuat', e.message);
        }
    }

    function openMyMutualFundsModal() {
        if (deferViewRead(openMyMutualFundsModal, ...arguments)) return;
        openMutualFundsMarketModal();
    }

    function openMutualFundsMarketModal() {
        if (deferViewRead(openMutualFundsMarketModal, ...arguments)) return;
        const panel = showFlow('Pasar Reksa Dana');
        flowText(panel, 'Jadwal Transaksi', 'Cutoff transaksi pukul 16:00 WIB. Valuasi harga unit mengikuti NAB harian.');

        if (!bridge.getMutualFunds) {
            flowText(panel, 'Status', 'Bridge reksa dana belum tersedia.');
            return;
        }

        try {
            const res = JSON.parse(bridge.getMutualFunds());
            if (!res.success) throw new Error(res.message || 'Gagal memuat reksa dana');

            flowText(panel, 'Total nilai kepemilikan saya', res.totalHoldingsValue);

            (res.funds || []).forEach(f => {
                const card = document.createElement('article');
                card.className = 'card';
                card.style.marginTop = '10px';

                const h = document.createElement('h3');
                h.textContent = `${f.name} (${f.typeLabel})`;
                card.append(h);

                flowText(card, 'Manajer Investasi', f.managerName);
                flowText(card, 'Tingkat risiko', f.riskLevel);
                flowText(card, 'NAB per unit', formatNav(f.navPerUnit));
                flowText(card, 'Total dana kelolaan (AUM)', f.totalAum);
                flowText(card, 'Unit saya miliki', `${f.myUnits} unit (${f.myHoldingsValue})`);
                flowText(card, 'Biaya beli / jual', `${f.entryFee} / ${f.exitFee}`);

                const btnRow = document.createElement('div');
                btnRow.style.display = 'flex';
                btnRow.style.gap = '8px';
                btnRow.style.flexWrap = 'wrap';
                btnRow.style.marginTop = '10px';

                const subBtn = document.createElement('button');
                subBtn.className = 'btn-primary';
                subBtn.textContent = 'Beli Unit (Subscribe)';
                subBtn.onclick = () => openSubscribeFundModal(f);

                const redBtn = document.createElement('button');
                redBtn.className = 'btn-secondary';
                redBtn.textContent = 'Cairkan Unit (Redeem)';
                redBtn.onclick = () => openRedeemFundModal(f);

                btnRow.append(subBtn, redBtn);
                card.append(btnRow);
                for (const order of f.orders || []) {
                    flowText(card, order.side === 'SUBSCRIBE' ? 'Pembelian unit' : 'Pencairan unit', order.message);
                    flowText(card, 'Jadwal penyelesaian', new Date(order.expectedSettlement).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}) + ' WIB');
                    flowText(card, 'Batas pembatalan', new Date(order.cancellationDeadline).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}) + ' WIB');
                    if (order.status === 'ACCEPTED' || order.status.startsWith('PENDING_')) {
                        const cancel = flowButton(card, 'Batalkan permintaan', () => {
                            try {
                                const receipt = JSON.parse(bridge.cancelFundOrder(JSON.stringify({fundId:f.id, orderId:order.orderId})));
                                if (!receipt.success) throw new Error(receipt.message);
                                refreshSnapshot(); openMutualFundsMarketModal();
                            } catch (error) { flowText(card, 'Pembatalan ditolak', error.message); }
                        });
                        cancel.disabled = res.gameTimestamp >= order.cancellationDeadline;
                        if (cancel.disabled) cancel.textContent = 'Batas pembatalan telah lewat';
                    }
                }
                panel.append(card);
            });
        } catch (e) {
            flowText(panel, 'Gagal memuat', e.message);
        }
    }

    function openSubscribeFundModal(fund) {
        if (deferViewRead(openSubscribeFundModal, ...arguments)) return;
        const panel = showFlow(`Beli unit · ${fund.name}`);
        flowText(panel, 'NAB acuan', `${formatNav(fund.navPerUnit)} per unit (Entry fee: 0.1%)`);

        const amtLabel = document.createElement('label');
        amtLabel.textContent = 'Nominal pembelian (IDR, minimal Rp 10.000)';
        const amtInput = document.createElement('input');
        amtInput.id = 'fund-subscribe-amount'; amtLabel.htmlFor = amtInput.id;
        amtInput.type = 'number';
        amtInput.className = 'input-field';
        amtInput.value = '1000000';
        amtInput.min = '10000';
        amtInput.step = '100000';

        const buyBtn = document.createElement('button');
        buyBtn.className = 'btn-primary';
        buyBtn.style.marginTop = '12px';
        buyBtn.textContent = 'Konfirmasi Pembelian Unit';

        const statusMsg = document.createElement('p');
        statusMsg.setAttribute('role', 'status');
        statusMsg.style.margin = '8px 0';

        const subscriptionId = generateSafeId('FUND-SUB');
        buyBtn.onclick = () => {
            try {
                const amt = Number(amtInput.value);
                if (amt < 10000) throw new Error('Minimal pembelian Rp 10.000');
                const req = { fundId: fund.id, amount: amtInput.value, requestId:subscriptionId };
                const res = JSON.parse(bridge.subscribeMutualFund(JSON.stringify(req)));
                if (!res.success) throw new Error(res.message);
                statusMsg.textContent = res.message;
                statusMsg.style.color = 'var(--positive)';
                playUiAccent(statusMsg, '--warning');
                refreshSnapshot();
                flowButton(panel, 'Lihat antrean reksa dana', () => openMutualFundsMarketModal());
            } catch (err) {
                statusMsg.textContent = 'Gagal: ' + err.message;
                statusMsg.style.color = 'var(--negative)';
            }
        };

        panel.append(amtLabel, amtInput, buyBtn, statusMsg);
    }

    function openRedeemFundModal(fund) {
        if (deferViewRead(openRedeemFundModal, ...arguments)) return;
        const panel = showFlow(`Cairkan unit · ${fund.name}`);
        flowText(panel, 'Unit dimiliki', `${fund.myUnits} unit (${fund.myHoldingsValue})`);
        flowText(panel, 'Biaya pencairan', 'Exit fee: 0.1%');

        const unitLabel = document.createElement('label');
        unitLabel.textContent = 'Jumlah unit yang dicairkan';
        const unitInput = document.createElement('input');
        unitInput.id = 'fund-redeem-units'; unitLabel.htmlFor = unitInput.id;
        unitInput.type = 'number';
        unitInput.className = 'input-field';
        unitInput.value = Number(fund.myUnits) > 0 ? fund.myUnits : '100';
        unitInput.step = '1';

        const redBtn = document.createElement('button');
        redBtn.className = 'btn-primary';
        redBtn.style.marginTop = '12px';
        redBtn.textContent = 'Konfirmasi Pencairan Unit';

        const statusMsg = document.createElement('p');
        statusMsg.setAttribute('role', 'status');
        statusMsg.style.margin = '8px 0';

        const redemptionId = generateSafeId('FUND-RED');
        redBtn.onclick = () => {
            try {
                const units = Number(unitInput.value);
                if (units <= 0) throw new Error('Jumlah unit harus lebih dari 0');
                const req = { fundId: fund.id, units: unitInput.value, requestId:redemptionId };
                const res = JSON.parse(bridge.redeemMutualFund(JSON.stringify(req)));
                if (!res.success) throw new Error(res.message);
                statusMsg.textContent = res.message;
                statusMsg.style.color = 'var(--positive)';
                playUiAccent(statusMsg, '--warning');
                refreshSnapshot();
                flowButton(panel, 'Lihat antrean reksa dana', () => openMutualFundsMarketModal());
            } catch (err) {
                statusMsg.textContent = 'Gagal: ' + err.message;
                statusMsg.style.color = 'var(--negative)';
            }
        };

        panel.append(unitLabel, unitInput, redBtn, statusMsg);
    }

    function openLoansModal(activeOnly = false) {
        if (deferViewRead(openLoansModal, ...arguments)) return;
        const panel = showFlow(activeOnly === true ? 'Utang berjalan' : 'Utang & Pinjaman Tenor');
        let loanRateText = 'bunga harian kompetitif mengikuti siklus pasar';
        if (bridge.getMacroAndSynthesisState) {
            try {
                const macro = JSON.parse(bridge.getMacroAndSynthesisState());
                if (macro.loanRateAnnual) {
                    const dailyRate = (macro.loanRateAnnual / 365).toFixed(3);
                    loanRateText = `bunga efektif ${macro.loanRateAnnual.toFixed(1)}% p.a. (~${dailyRate}% per hari game)`;
                }
            } catch(e) {}
        }
        flowText(panel, 'Ketentuan Fasilitas', `Tenor fleksibel 7, 14, atau 30 hari game dengan ${loanRateText}.`);

        if (!bridge.getLoans || !bridge.getLoanProducts) {
            flowText(panel, 'Status', 'Bridge pinjaman belum tersedia.');
            return;
        }

        try {
            const lRes = JSON.parse(bridge.getLoans());
            flowText(panel, 'Total sisa pokok pinjaman pribadi', lRes.totalPersonalDebt);

            const addBtn = document.createElement('button');
            addBtn.className = 'btn-primary';
            addBtn.style.marginBottom = '12px';
            addBtn.textContent = '+ Ajukan Pinjaman Baru';
            addBtn.onclick = () => openDisburseLoanModal('LOAN-PERS-01');
            panel.append(addBtn);

            const activeLoans = (lRes.loans || []).filter(loan => activeOnly !== true || !loan.isClosed);
            if (activeLoans.length === 0) {
                flowText(panel, 'Status pinjaman', 'Belum ada pinjaman aktif.');
            } else {
                activeLoans.forEach(l => {
                    const card = document.createElement('article');
                    card.className = 'card';
                    card.style.marginTop = '10px';

                    const h = document.createElement('h3');
                    h.textContent = `${({'LOAN-PERS-01': 'Pinjaman Pribadi Multiguna', 'LOAN-PERS-02': 'Pembiayaan Tunai Personal', 'LOAN-CORP-01': 'Kredit Modal Kerja Usaha'})[l.productId] || 'Pinjaman'} (#${l.id})`;
                    card.append(h);

                    renderLoanAccountContext(card,l);
                    flowText(card, 'Status', l.status);
                    flowText(card, 'Plafon awal', l.originalPrincipal);
                    flowText(card, 'Sisa pokok utang', l.remainingPrincipal);
                    flowText(card, 'Sisa tenor', `${l.remainingDays} dari ${l.tenorDays} hari game`);
                    flowText(card, 'Bunga harian terakumulasi', l.accruedInterest);
                    flowText(card, 'Penalti keterlambatan', l.accruedPenalty);
                    flowText(card, 'Total pelunasan penuh', l.totalPayoff);
                    flowText(card, 'Estimasi angsuran harian', l.dailyEstimate);

                    if (!l.isClosed) {
                        const btnRow = document.createElement('div');
                        btnRow.style.display = 'flex';
                        btnRow.style.flexWrap = 'wrap';
                        btnRow.style.gap = '8px';
                        btnRow.style.marginTop = '10px';

                        const payBtn = document.createElement('button');
                        payBtn.className = 'btn-primary';
                        payBtn.textContent = 'Bayar Cicilan';
                        payBtn.onclick = () => openPayInstallmentModal(l);

                        const prepayBtn = document.createElement('button');
                        prepayBtn.className = 'btn-secondary';
                        prepayBtn.textContent = 'Pelunasan Awal (Prepay)';
                        const prepayRequestId = generateSafeId('LOAN-PREPAY');
                        prepayBtn.onclick = () => {
                            if (confirm(`Lunasi seluruh sisa pinjaman ${l.totalPayoff}?`)) {
                                try {
                                    const r = JSON.parse(bridge.prepayLoanRequest(JSON.stringify({loanId:l.id, requestId:prepayRequestId})));
                                    if (!r.success) throw new Error(r.message);
                                    showGameToast('success', 'Pelunasan Berhasil', r.message, 'LOAN_PREPAY:' + l.id);
                                    refreshSnapshot();
                                    openLoansModal();
                                } catch (err) { showGameToast('info', 'Pelunasan Gagal', err.message); }
                            }
                        };

                        const restBtn = document.createElement('button');
                        restBtn.className = 'btn-secondary';
                        restBtn.textContent = 'Restrukturisasi Tenor';
                        restBtn.onclick = () => {
                            const addDays = prompt('Masukkan jumlah hari perpanjangan tenor:', '7');
                            if (addDays && Number(addDays) > 0) {
                                try {
                                    const r = JSON.parse(bridge.restructureLoan(JSON.stringify({ loanId: l.id, additionalDays: Number(addDays) })));
                                    if (!r.success) throw new Error(r.message);
                                    showGameToast('success', 'Restrukturisasi Berhasil', r.message, 'LOAN_RESTRUCTURE:' + l.id);
                                    refreshSnapshot();
                                    openLoansModal();
                                } catch (err) { showGameToast('info', 'Restrukturisasi Gagal', err.message); }
                            }
                        };

                        btnRow.append(payBtn, prepayBtn, restBtn);
                        card.append(btnRow);
                    }
                    panel.append(card);
                });
            }
        } catch (e) {
            flowText(panel, 'Gagal memuat pinjaman', e.message);
        }
    }

    function openDisburseLoanModal(defaultProductId, companyId = null) {
        if (deferViewRead(openDisburseLoanModal, ...arguments)) return;
        const panel = showFlow('Pengajuan Fasilitas Pembiayaan');
        playUiEntrance(panel);
        const form = node('section', 'card portrait-finance');
        const product = node('select', 'input-field'); product.id = 'loan-product';
        const company = node('select', 'input-field'); company.id = 'loan-company';
        const companyField = node('div');
        const tenor = node('select', 'input-field'); tenor.id = 'loan-tenor';
        const amount = node('input', 'input-field'); amount.id = 'loan-amount';
        amount.type = 'number'; amount.step = '1'; amount.inputMode = 'numeric';
        const ceiling = node('section', 'card portrait-finance');
        const options = node('div', 'portrait-choices');
        const estimate = node('section', 'card portrait-finance');
        const status = node('p'); status.setAttribute('role', 'status');
        const review = node('div');
        const reviewButton = node('button', 'btn-primary', 'Tinjau pengajuan');
        reviewButton.type = 'button';
        const kindIcon = portraitImage('pinjaman-pribadi.svg');
        const productLabel = node('label', '', 'Produk pembiayaan'); productLabel.htmlFor = product.id;
        const companyLabel = node('label', '', 'Perusahaan peminjam'); companyLabel.htmlFor = company.id;
        const tenorLabel = node('label', '', 'Tenor · hari game'); tenorLabel.htmlFor = tenor.id;
        const amountLabel = node('label', '', 'Nominal pinjaman (IDR)'); amountLabel.htmlFor = amount.id;
        companyField.append(companyLabel, company);
        form.append(kindIcon, productLabel, product, companyField, tenorLabel, tenor);
        panel.append(form, ceiling, estimate, reviewButton, status, review);

        let products;
        let companyNames = new Map();
        try {
            const data = bridgeResult('getLoanProducts');
            products = [data.personalCashProduct, data.products.find(item => item.productId === 'LOAN-CORP-01')];
            products.forEach(item => product.append(new Option(item.name, item.productId)));
            product.value = defaultProductId === 'LOAN-CORP-01' ? defaultProductId : products[0].productId;
        } catch (error) {
            reviewButton.disabled = true;
            status.textContent = error.message;
            return;
        }

        function requestFor(principal) {
            const isPersonal = product.value === products[0].productId;
            return {productId: product.value, isPersonal, companyId: isPersonal ? null : company.value,
                principal: String(principal), tenorDays: Number(tenor.value)};
        }

        function recipient(request, quote) {
            if (!request.isPersonal) return companyNames.get(request.companyId) || quote.accountId;
            return latestSnapshot?.personalAccount?.id === quote.accountId
                ? latestSnapshot.personalAccount.name || quote.accountId : quote.accountId;
        }

        function drawQuote(quote, request, target) {
            flowText(target, 'Rekening penerima', recipient(request, quote));
            flowText(target, 'Pokok pinjaman', formatMoney(quote.principalRaw, quote.currency));
            flowText(target, 'Biaya provisi', formatMoney(quote.feeRaw, quote.currency));
            flowText(target, 'Dana bersih', formatMoney(quote.netCashRaw, quote.currency));
        }

        function renderEstimate() {
            review.replaceChildren();
            status.textContent = '';
            reviewButton.disabled = true;
            estimate.replaceChildren(node('h2', 'card-title', 'Perkiraan pencairan'));
            if (!amount.checkValidity() || !amount.value || !companyField.hidden && !company.value) return;
            const request = requestFor(amount.value);
            try {
                const quote = bridgeResult('getLoanQuote', JSON.stringify(request));
                if (!quote.eligible) throw new Error('Nominal melampaui plafon yang tersedia.');
                drawQuote(quote, request, estimate);
                reviewButton.disabled = false;
            } catch (error) {
                status.textContent = error.message;
            }
        }

        function renderCeiling(resetAmount = false) {
            review.replaceChildren();
            estimate.replaceChildren(node('h2', 'card-title', 'Perkiraan pencairan'));
            options.replaceChildren();
            status.textContent = '';
            reviewButton.disabled = true;
            ceiling.replaceChildren(node('h2', 'card-title', 'Sisa plafon'));
            const item = products.find(entry => entry.productId === product.value);
            const minimum = item.minPrincipalRaw;
            amount.min = String(minimum);
            try {
                if (!companyField.hidden && !company.value) throw new Error('Pilih perusahaan peminjam.');
                const limit = bridgeResult('getLoanQuote', JSON.stringify(requestFor(minimum)));
                const maximum = Math.floor(Number(limit.maxPrincipalRaw));
                if (!Number.isSafeInteger(maximum) || maximum < 0) throw new Error('Plafon belum tersedia.');
                const available = limit.eligible && maximum >= minimum;
                ceiling.append(node('strong', 'portrait-amount', formatMoney(maximum, limit.currency)));
                if (!available) {
                    flowText(estimate, 'Rekening penerima', recipient(requestFor(minimum), limit));
                    ceiling.append(node('p', 'caption', `Di bawah minimum ${formatMoney(minimum, limit.currency)}.`));
                    return;
                }
                amount.max = String(maximum);
                if (resetAmount || !amount.checkValidity() || !amount.value)
                    amount.value = String(Math.min(maximum, 10000000));
                ceiling.append(amountLabel, options, amount);
                for (const principal of new Set([minimum, Math.floor((minimum + maximum) / 2), maximum])) {
                    const button = node('button', 'btn-secondary', formatMoney(principal, limit.currency));
                    button.type = 'button';
                    button.dataset.loanAmount = String(principal);
                    button.onclick = () => {
                        amount.value = String(principal);
                        renderEstimate();
                        markAmount();
                    };
                    options.append(button);
                }
                renderEstimate();
                markAmount();
            } catch (error) {
                status.textContent = error.message;
            }
        }

        function markAmount() {
            for (const button of options.children)
                button.setAttribute('aria-pressed', String(button.dataset.loanAmount === amount.value));
        }

        function updateProduct() {
            const isPersonal = product.value === products[0].productId;
            companyField.hidden = isPersonal;
            kindIcon.src = 'images/portrait/' + (isPersonal ? 'pinjaman-pribadi.svg' : 'modal-kerja.svg');
            const item = products.find(entry => entry.productId === product.value);
            tenor.replaceChildren(...item.availableTenors.map(days => new Option(String(days), String(days))));
            if (item.availableTenors.includes(14)) tenor.value = '14';
            if (!isPersonal && !company.options.length) {
                try {
                    const data = bridgeResult('getCompanies');
                    companyNames = new Map(data.companies.map(entry => [entry.id, entry.name]));
                    for (const [id, name] of companyNames) company.append(new Option(name, id));
                    if (companyNames.has(companyId)) company.value = companyId;
                } catch (error) {
                    renderCeiling(true);
                    status.textContent = error.message;
                    return;
                }
            }
            renderCeiling(true);
        }

        product.onchange = updateProduct;
        company.onchange = () => renderCeiling(true);
        tenor.onchange = () => renderCeiling();
        amount.oninput = () => { renderEstimate(); markAmount(); };
        reviewButton.onclick = () => {
            try {
                const request = requestFor(amount.value);
                const quote = bridgeResult('getLoanQuote', JSON.stringify(request));
                if (!quote.eligible) {
                    renderCeiling();
                    throw new Error('Plafon berubah. Pilih nominal dan tinjau kembali.');
                }
                const card = node('section', 'card portrait-finance');
                card.append(node('h2', 'card-title', 'Tinjauan pencairan'));
                drawQuote(quote, request, card);
                flowText(card, 'Tenor', `${quote.tenorDays} hari game`);
                flowText(card, 'Suku bunga', quote.dailyRate);
                flowText(card, 'Estimasi angsuran harian', quote.dailyEstimate);
                flowText(card, 'Denda keterlambatan', '5% sederhana per 24 jam nyata');
                const confirmButton = node('button', 'btn-primary', 'Konfirmasi & Cairkan');
                const receipt = node('p'); receipt.setAttribute('role', 'status');
                const send = {...request, requestId:generateSafeId('LOAN'), expectedQuoteVersion:quote.quoteVersion};
                confirmButton.onclick = async () => {
                    confirmButton.disabled = true;
                    try {
                        if (clockSyncRunning) await clockSyncPromise;
                        if (!card.isConnected) return;
                        const result = bridgeResult('disburseReviewedLoan', JSON.stringify(send));
                        receipt.textContent = result.message || 'Pinjaman berhasil dicairkan.';
                        reviewButton.disabled = true;
                        reviewButton.hidden = true;
                        form.inert = true;
                        ceiling.inert = true;
                        refreshSnapshot();
                        flowButton(card, 'Lihat pinjaman', openLoansModal);
                    } catch (error) {
                        if (/STALE_QUOTE/.test(error.message)) {
                            renderCeiling();
                            status.textContent = 'Kuotasi berubah. Tinjau pengajuan kembali.';
                        } else {
                            receipt.textContent = error.message;
                            confirmButton.disabled = false;
                        }
                    }
                };
                card.append(confirmButton, receipt);
                review.replaceChildren(card);
                confirmButton.focus();
            } catch (error) {
                status.textContent = error.message;
            }
        };

        updateProduct();
    }

    function renderLoanAccountContext(panel, loan) {
        flowText(panel,'Peminjam',loan.borrowerName || 'Nama peminjam tidak tersedia');
        flowText(panel,'Akun sumber cicilan',loan.paymentAccountName || 'Akun sumber cicilan tidak tersedia');
    }

    function openPayInstallmentModal(loan) {
        if (deferViewRead(openPayInstallmentModal, ...arguments)) return;
        const panel = showFlow(`Bayar cicilan · #${loan.id}`);
        renderLoanAccountContext(panel,loan);
        flowText(panel, 'Sisa pokok utang', loan.remainingPrincipal);
        flowText(panel, 'Bunga + penalti tertunggak', `${loan.accruedInterest} + ${loan.accruedPenalty}`);
        flowText(panel, 'Total pelunasan penuh', loan.totalPayoff);
        flowText(panel, 'Estimasi angsuran harian', loan.dailyEstimate);

        const amtLabel = document.createElement('label');
        amtLabel.textContent = 'Jumlah pembayaran cicilan (IDR)';
        const amtInput = document.createElement('input');
        amtInput.id = 'loan-payment-amount'; amtLabel.htmlFor = amtInput.id;
        amtInput.type = 'number';
        amtInput.className = 'input-field';
        amtInput.value = '1000000';
        amtInput.step = '100000';

        const payBtn = document.createElement('button');
        payBtn.className = 'btn-primary';
        payBtn.style.marginTop = '12px';
        payBtn.textContent = 'Setor Pembayaran Cicilan';

        const statusMsg = document.createElement('p');
        statusMsg.setAttribute('role', 'status');
        statusMsg.style.margin = '8px 0';

        const paymentRequestId = generateSafeId('LOAN-PAY');
        payBtn.onclick = () => {
            try {
                const amt = Number(amtInput.value);
                if (amt <= 0) throw new Error('Nominal bayar harus lebih dari 0');
                const req = { loanId: loan.id, amount: amtInput.value, requestId:paymentRequestId };
                const res = JSON.parse(bridge.payLoan(JSON.stringify(req)));
                if (!res.success) throw new Error(res.message);
                payBtn.disabled = true;
                amtInput.disabled = true;
                statusMsg.textContent = res.message;
                statusMsg.style.color = 'var(--positive)';
                playUiAccent(statusMsg);
                refreshSnapshot();
                setTimeout(() => { if (panel.isConnected) { closeFlow(); openLoansModal(); } }, 600);
            } catch (err) {
                statusMsg.textContent = 'Pembayaran gagal: ' + err.message;
                statusMsg.style.color = 'var(--negative)';
            }
        };

        panel.append(amtLabel, amtInput, payBtn, statusMsg);
    }

    function openPeriodicMissionsModal(activeTab = 'DAILY', claimedMissionId = null) {
        if (deferViewRead(openPeriodicMissionsModal, ...arguments)) return;
        if (!['DAILY', 'WEEKLY', 'CAREER'].includes(activeTab)) activeTab = 'DAILY';
        const panel = showFlow('Pusat Misi & Target');
        flowText(panel, 'Pusat Misi Terpadu', 'Selesaikan target harian, mingguan, dan misi karier untuk memperoleh hadiah modal kas dan reputasi.');

        const navWrap = document.createElement('div');
        navWrap.className = 'mission-tabs-nav';

        const tabs = [
            { id: 'DAILY', label: 'Misi harian' },
            { id: 'WEEKLY', label: 'Misi mingguan' },
            { id: 'CAREER', label: 'Target karier' }
        ];

        tabs.forEach(t => {
            const btn = document.createElement('button');
            btn.className = 'subtab-pill' + (activeTab === t.id ? ' active' : '');
            btn.setAttribute('aria-pressed', String(activeTab === t.id));
            btn.textContent = t.label;
            btn.type = 'button';
            btn.onclick = () => openPeriodicMissionsModal(t.id);
            navWrap.appendChild(btn);
        });
        panel.appendChild(navWrap);

        const contentBox = document.createElement('div');
        contentBox.className = 'mission-content-box';
        panel.appendChild(contentBox);

        try {
            if (activeTab === 'CAREER') {
                const snap = latestSnapshot;
                const missions = (snap && snap.career && snap.career.missions) || [];
                if (!missions.length) {
                    flowText(contentBox, 'Target Karier', 'Belum ada misi karier yang tersedia saat ini.');
                    return;
                }

                // Sort: siap diklaim -> belum selesai -> sudah diklaim
                const sorted = missions.slice().sort((a, b) => {
                    const score = m => (m.completed && !m.claimed) ? 0 : (!m.completed ? 1 : 2);
                    return score(a) - score(b);
                });

                sorted.forEach(m => {
                    const card = document.createElement('article');
                    card.className = 'card mission-card';
                    card.dataset.missionId = m.id;

                    const isReady = m.completed && !m.claimed;
                    const isClaimed = Boolean(m.claimed);

                    const meta = node('div', 'section-heading');
                    meta.append(node('span', 'eyebrow', 'Target karier'), node('span', isReady ? 'badge-owned' : 'badge', isClaimed ? 'Sudah diklaim' : isReady ? 'Selesai · siap klaim' : 'Dalam proses'));
                    card.append(meta, node('h3', '', m.title), node('p', '', m.description));
                    flowText(card, 'Progres', m.progress || (isReady || isClaimed ? 'Selesai' : 'Belum selesai'));
                    flowText(card, 'Imbalan misi', m.reward);

                    if (isReady) {
                        const claimBtn = document.createElement('button');
                        claimBtn.className = 'btn-primary';
                        claimBtn.style.marginTop = '10px';
                        claimBtn.textContent = 'Klaim hadiah karier';
                        let claiming = false;
                        claimBtn.onclick = () => {
                            if (claiming) return;
                            claiming = true;
                            claimBtn.disabled = true;
                            claimBtn.textContent = 'Mengklaim...';
                            try {
                                const r = JSON.parse(bridge.claimMission(m.id));
                                if (!r.success) throw new Error(r.message);
                                showGameToast('success', 'Misi Karier Selesai!', r.message || 'Hadiah berhasil diklaim');
                                refreshSnapshot();
                                openPeriodicMissionsModal('CAREER', m.id);
                            } catch (err) {
                                claiming = false;
                                claimBtn.disabled = false;
                                claimBtn.textContent = 'Klaim hadiah karier';
                                showGameToast('info', 'Klaim Gagal', err.message);
                            }
                        };
                        card.appendChild(claimBtn);
                    }
                    contentBox.appendChild(card);
                });

            } else {
                // DAILY or WEEKLY
                if (!bridge.getPeriodicMissions) {
                    flowText(contentBox, 'Status', 'Bridge misi periodik belum tersedia.');
                    return;
                }
                const mRes = JSON.parse(bridge.getPeriodicMissions());
                if (!mRes.success) throw new Error(mRes.message || 'Gagal memuat misi');

                const allList = mRes.activeMissions || [];
                const filtered = allList.filter(m => (m.period || '').toUpperCase() === activeTab);

                // Header countdown
                const headerNotice = document.createElement('div');
                headerNotice.className = 'card';
                flowText(headerNotice, 'Periode misi', activeTab === 'DAILY' ? 'Harian dalam kalender game' : 'Mingguan dalam kalender game');
                contentBox.appendChild(headerNotice);

                if (!filtered.length) {
                    flowText(contentBox, 'Misi aktif', `Belum ada misi ${activeTab === 'DAILY' ? 'harian' : 'mingguan'} untuk periode ini.`);
                    return;
                }

                // Sort: siap klaim -> belum selesai -> sudah diklaim
                const sorted = filtered.slice().sort((a, b) => {
                    const score = m => (m.completed && !m.claimed) ? 0 : (!m.completed ? 1 : 2);
                    return score(a) - score(b);
                });

                sorted.forEach(m => {
                    const card = document.createElement('article');
                    card.className = 'card mission-card';
                    card.dataset.missionId = m.id;

                    const isReady = m.completed && !m.claimed;
                    const isClaimed = Boolean(m.claimed);

                    const meta = node('div', 'section-heading');
                    meta.append(node('span', 'eyebrow', m.periodLabel || (activeTab === 'DAILY' ? 'Harian' : 'Mingguan')), node('span', isReady ? 'badge-owned' : 'badge', isClaimed ? 'Sudah diklaim' : isReady ? 'Selesai · siap klaim' : 'Dalam proses'));
                    card.append(meta, node('h3', '', m.title), node('p', '', m.description));
                    flowText(card, 'Progres', m.progress || (m.currentProgress == null || m.targetProgress == null ? null : `${m.currentProgress} / ${m.targetProgress}`));
                    flowText(card, 'Hadiah', m.cashReward == null || m.xpReward == null ? null : `${m.cashReward} + ${m.xpReward}`);

                    if (isReady) {
                        const claimBtn = document.createElement('button');
                        claimBtn.className = 'btn-primary';
                        claimBtn.style.marginTop = '10px';
                        claimBtn.textContent = `Klaim hadiah (${m.cashReward} + ${m.xpReward})`;
                        let claiming = false;
                        claimBtn.onclick = () => {
                            if (claiming) return;
                            claiming = true;
                            claimBtn.disabled = true;
                            claimBtn.textContent = 'Mengklaim...';
                            try {
                                const r = JSON.parse(bridge.claimPeriodicMission(m.id));
                                if (!r.success) throw new Error(r.message);
                                showGameToast('success', 'Misi Selesai!', r.message || 'Hadiah berhasil diklaim', 'MISSION_CLAIM:' + m.id);
                                refreshSnapshot();
                                openPeriodicMissionsModal(activeTab, m.id);
                            } catch (err) {
                                claiming = false;
                                claimBtn.disabled = false;
                                claimBtn.textContent = `Klaim hadiah (${m.cashReward} + ${m.xpReward})`;
                                showGameToast('info', 'Klaim Gagal', err.message);
                            }
                        };
                        card.appendChild(claimBtn);
                    }
                    contentBox.appendChild(card);
                });
            }
        } catch (e) {
            flowText(contentBox, 'Gagal memuat misi', e.message);
        }
        if (claimedMissionId != null) {
            const claimedCard = contentBox.querySelector(`[data-mission-id="${CSS.escape(String(claimedMissionId))}"]`);
            playUiAccent(claimedCard);
        }
    }

    function openLeagueAndRivalModal(mode = 'NET_WORTH') {
        if (deferViewRead(openLeagueAndRivalModal, ...arguments)) return;
        if (!['NET_WORTH', 'WEEKLY_RETURN'].includes(mode)) mode = 'NET_WORTH';
        const panel=showFlow('Liga & rival');
        playUiEntrance(panel, 160, 0);
        try {
            const rival=bridgeResult('getRivalStatus');
            const card=node('section','card');
            card.style.cssText = 'background:linear-gradient(135deg, rgba(255,82,82,0.12) 0%, rgba(21,31,58,0.85) 100%); border:1px solid rgba(255,82,82,0.4); border-radius:12px; padding:14px; margin-bottom:14px;';
            card.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                    <span class="eyebrow" style="color:var(--negative); font-weight:700;">⚔️ TANTANGAN RIVAL MINGGUAN</span>
                    <span class="m-tag ${Number(rival.returnDifference) >= 0 ? 'pos' : 'neg'}" style="font-weight:700;">${rival.returnDifference || '0.00%'}</span>
                </div>
                <div style="display:grid; grid-template-columns:1fr auto 1fr; gap:8px; align-items:center; text-align:center; padding:10px 6px; background:rgba(0,0,0,0.3); border-radius:10px; margin-bottom:10px; border:1px solid var(--border);">
                    <div>
                        <small style="color:var(--text-muted); font-size:0.68rem; display:block;">KAMU</small>
                        <strong style="color:var(--gold); font-size:0.95rem; display:block; margin:2px 0;">${rival.playerNetWorth}</strong>
                        <span style="font-size:0.75rem; color:${Number(rival.playerWeeklyReturn) >= 0 ? 'var(--positive)' : 'var(--negative)'}; font-weight:700;">${rival.playerWeeklyReturn}</span>
                    </div>
                    <div style="font-weight:900; font-size:1.15rem; color:var(--text-muted); padding:0 4px;">VS</div>
                    <div>
                        <small style="color:var(--text-muted); font-size:0.68rem; display:block;">${rival.rivalName}</small>
                        <strong style="color:var(--text); font-size:0.95rem; display:block; margin:2px 0;">${rival.rivalNetWorth}</strong>
                        <span style="font-size:0.75rem; color:${Number(rival.rivalWeeklyReturn) >= 0 ? 'var(--positive)' : 'var(--negative)'}; font-weight:700;">${rival.rivalWeeklyReturn}</span>
                    </div>
                </div>
                <div style="font-size:0.74rem; color:var(--text-secondary); line-height:1.45; background:rgba(227,189,127,0.08); border-radius:8px; padding:6px 10px;">
                    🛡️ <b>Gaya Rival:</b> ${rival.rivalStyle} (${rival.rivalTitle})<br>
                    ${rival.summary || 'Kalahkan return mingguan rival untuk naik divisi liga dan merebut hadiah reputasi!'}
                </div>
            `;
            panel.append(card);
            const label=node('label','','Urutkan peringkat');label.htmlFor='league-mode';
            const filter=node('select','input-field');filter.id='league-mode';
            [['NET_WORTH','Total kekayaan'],['WEEKLY_RETURN','Return minggu berjalan']].forEach(([value,title])=>{const option=node('option','',title);option.value=value;filter.append(option);});
            filter.value=mode;filter.onchange=()=>openLeagueAndRivalModal(filter.value);panel.append(label,filter);
            const data=bridgeResult('getLeagueLeaderboard',mode);
            panel.append(node('h2','',`${data.tierLabel} · Minggu ${data.seasonWeek}`));
            metricCard(panel,'Peringkat kamu',data.playerRank == null ? 'Belum tersedia' : `#${data.playerRank}`,data.playerRank == null ? 'Return memerlukan periode dan modal tertimbang yang valid.' : `${data.totalCompetitors} peserta`);
            const lb = data.leaderboard || [];
            if (!lb.length) emptyState(panel, 'Peringkat belum tersedia', 'Belum ada peserta yang dapat ditampilkan untuk periode ini.');
            if (lb.length >= 3) {
                const podium = node('div', 'leaderboard-podium');
                // Order: 2 (left), 1 (center), 3 (right)
                const top3 = [lb[1], lb[0], lb[2]];
                top3.forEach(entry => {
                    const r = entry.rank;
                    const pItem = node('div', `podium-item rank-${r}`);
                    if (entry.isPlayer) pItem.classList.add('player-row');
                    const avatar = node('div', 'podium-avatar');
                    if (entry.avatarPath && !entry.isPlayer) {
                        const img = node('img');
                        img.src = entry.avatarPath;
                        img.style.cssText = 'width:100%; height:100%; border-radius:50%; object-fit:cover;';
                        avatar.append(img);
                    } else {
                        avatar.append(node('span', '', (entry.name || '?').charAt(0)));
                    }
                    avatar.append(node('span', 'podium-rank-badge', `#${r}`));
                    pItem.append(avatar, node('div', 'podium-name', entry.name), node('div', 'podium-score', mode === 'WEEKLY_RETURN' ? (entry.weeklyReturn || entry.weeklyReturnPercent || 'Belum tersedia') : entry.netWorth));
                    if (!entry.isPlayer) {
                        pItem.tabIndex = 0;
                        pItem.setAttribute('role', 'button');
                        pItem.setAttribute('aria-label', `Lihat profil ${entry.name}`);
                        pItem.style.cursor = 'pointer';
                        pItem.onclick = () => openNpcProfileModal(entry);
                        pItem.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pItem.click(); } };
                    }
                    podium.append(pItem);
                });
                panel.append(podium);
            }

            // Quick actions & Paging (LT-26 / LT-27)
            const listContainer = node('div', 'leaderboard-list');
            panel.append(listContainer);

            let visibleCount = Math.min(50, lb.length);
            const renderBatch = () => {
                listContainer.replaceChildren();
                for (let i = 0; i < visibleCount; i++) {
                    const entry = lb[i];
                    const row = node('section', 'data-row');
                    if (entry.isPlayer) row.classList.add('player-row');
                    row.style.cssText = 'display:flex; justify-content:space-between; align-items:center; min-height:48px; padding:8px 12px; border-bottom:1px solid var(--border);';
                    if (!entry.isPlayer) {
                        row.tabIndex = 0;
                        row.setAttribute('role', 'button');
                        row.setAttribute('aria-label', `Lihat profil ${entry.name}`);
                        row.style.cursor = 'pointer';
                        row.onclick = () => openNpcProfileModal(entry);
                        row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } };
                    }

                    const left = node('div');
                    left.style.cssText = 'display:flex; align-items:center; gap:10px;';
                    if (entry.avatarPath && !entry.isPlayer) {
                        const avImg = node('img');
                        avImg.src = entry.avatarPath;
                        avImg.style.cssText = 'width:38px; height:38px; border-radius:50%; object-fit:cover; border:1px solid var(--border); flex-shrink:0;';
                        left.append(avImg);
                    }
                    const identity = node('div');
                    identity.append(node('strong', '', `#${entry.rank} ${entry.name}`), node('small', '', `${entry.title} · ${entry.style}`));
                    left.append(identity);

                    const score = node('strong', '', mode === 'WEEKLY_RETURN' ? (entry.weeklyReturn || entry.weeklyReturnPercent || 'Belum tersedia') : entry.netWorth);
                    score.style.whiteSpace = 'nowrap';
                    row.append(left, score);
                    listContainer.append(row);
                }
            };
            renderBatch();

            if (lb.length > 50) {
                const navRow = node('div', 'flex-row');
                navRow.style.cssText = 'margin:12px 0; gap:8px; display:flex; flex-wrap:wrap;';
                if (visibleCount < lb.length) {
                    const loadMore = flowButton(navRow, `Muat 50 peserta berikutnya (${visibleCount}/${lb.length})`, () => {
                        visibleCount = Math.min(visibleCount + 50, lb.length);
                        renderBatch();
                    });
                    loadMore.style.minHeight = '48px';
                }
                const playerRank = data.playerRank;
                if (playerRank && playerRank > visibleCount) {
                    const jumpBtn = flowButton(navRow, `Lompat ke Peringkat Saya (#${playerRank})`, () => {
                        visibleCount = Math.min(lb.length, Math.ceil(playerRank / 50) * 50);
                        renderBatch();
                        setTimeout(() => {
                            const playerEl = listContainer.querySelector('.player-row');
                            if (playerEl) playerEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        }, 50);
                    });
                    jumpBtn.style.minHeight = '48px';
                }
                panel.append(navRow);
            }

            flowButton(panel, 'Riwayat hasil mingguan', openPerformanceReport);
        } catch(error) { flowText(panel, 'Liga belum dapat dimuat', error.message); }
    }

    function openNpcProfileModal(entry) {
        if (deferViewRead(openNpcProfileModal, ...arguments)) return;
        let profile = entry;
        if (bridge.getNpcProfile) {
            try {
                const detailed = JSON.parse(bridge.getNpcProfile(entry.id));
                if (detailed && detailed.success) {
                    profile = { ...entry, ...detailed, rank: (detailed.rank > 0 ? detailed.rank : (entry.rank || 1)) };
                }
            } catch (e) {}
        }

        const panel = showFlow(profile.name || 'Profil Investor');
        playUiEntrance(panel, 160, 0);

        // Kartu Identitas & Avatar Anime (REV-05 / Opsi B)
        const headerCard = node('section', 'card');
        headerCard.style.cssText = 'display:flex; gap:14px; align-items:center; margin-bottom:14px; background:linear-gradient(135deg, rgba(227,189,127,0.12) 0%, rgba(21,31,58,0.7) 100%); border:1px solid var(--gold); border-radius:12px; padding:14px;';
        const avatarImg = node('img');
        avatarImg.src = profile.avatarPath || `img/avatars/avatar_${String(profile.avatarId || 1).padStart(3, '0')}.webp`;
        avatarImg.style.cssText = 'width:64px; height:64px; border-radius:50%; object-fit:cover; border:2px solid var(--gold); background:var(--surface-raised); flex-shrink:0;';
        avatarImg.onerror = () => { avatarImg.style.display = 'none'; };

        const headInfo = node('div');
        headInfo.style.cssText = 'flex:1; min-width:0;';
        const rankText = profile.netWorthRank != null && profile.weeklyReturnRank != null
            ? `Peringkat #${profile.netWorthRank}`
            : `#${profile.rank || 1} di Leaderboard`;
        headInfo.innerHTML = `
            <div class="npc-profile-tags" style="display:flex; align-items:center; margin-bottom:2px;">
                <span class="m-tag pos" style="font-size:0.68rem; font-weight:700;">${profile.title || 'Taipan Pasar'}</span>
                <span class="m-tag neutral" style="font-size:0.68rem;">${rankText}</span>
            </div>
            <h2 style="font-size:1.2rem; color:var(--gold); font-weight:700; margin:4px 0 2px;">${profile.name}</h2>
            <div style="font-size:0.75rem; color:var(--text-secondary);">Gaya: <b>${profile.style || 'SEIMBANG'}</b> · Return: <b style="color:var(--positive);">${profile.weeklyReturn || '+0.00%'}</b></div>
        `;
        headerCard.append(avatarImg, headInfo);
        panel.append(headerCard);

        // 4 Tabs: Sub-menu Pill Segmen Langsung Terlihat (Comment 6)
        const tabContainer = node('div', 'subtab-pills-bar npc-profile-tabs');
        tabContainer.style.cssText = 'display:flex; gap:6px; background:rgba(0,0,0,0.4); padding:4px; border-radius:12px; border:1px solid var(--border); margin-bottom:14px;';
        const tabs = ['Ringkasan', 'Saham', 'Bisnis', 'Riwayat'];
        let activeTab = 'Ringkasan';
        const contentArea = node('div', 'tab-content');

        const renderTab = (tabName) => {
            activeTab = tabName;
            tabContainer.querySelectorAll('button').forEach(btn => {
                const isCur = btn.dataset.tab === activeTab;
                btn.className = 'subtab-pill' + (isCur ? ' active' : '');
                btn.style.cssText = 'flex:1; padding:8px 0; font-size:0.8rem; font-weight:700; text-align:center; min-height:38px; border-radius:9px;';
            });
            contentArea.replaceChildren();

            if (tabName === 'Ringkasan') {
                const kpi = node('section', 'card');
                metricCard(kpi, 'KEKAYAAN BERSIH', profile.netWorth || 'Belum tersedia', profile.weeklyReturn ? `${profile.weeklyReturn} minggu berjalan` : 'Basis modal awal');

                const splitGrid = node('div', 'stats-grid npc-profile-stats');
                splitGrid.style.cssText = 'display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-top:10px;';
                const c1 = node('div', 'card'); c1.innerHTML = `<small style="color:var(--text-muted);">Saldo Kas Likuid</small><br><strong>${profile.cash || 'Belum tersedia'}</strong>`;
                const c2 = node('div', 'card'); c2.innerHTML = `<small style="color:var(--text-muted);">Valuasi Saham</small><br><strong>${profile.stockValuation || 'Rp 0'}</strong>`;
                const c3 = node('div', 'card'); c3.innerHTML = `<small style="color:var(--text-muted);">Gaya Trading</small><br><strong>${profile.style || 'SEIMBANG'}</strong>`;
                const c4 = node('div', 'card'); c4.innerHTML = `<small style="color:var(--text-muted);">Peringkat Liga</small><br><strong>#${profile.netWorthRank || profile.rank || 1} Kekayaan · #${profile.weeklyReturnRank || 1} Return</strong>`;
                splitGrid.append(c1, c2, c3, c4);
                contentArea.append(kpi, splitGrid);
            } else if (tabName === 'Saham') {
                const sCard = node('section', 'card');
                const positions = profile.positions || [];
                if (!positions.length) {
                    sCard.append(node('h3', 'card-title', 'Portofolio Saham NPC'));
                    emptyState(sCard, 'Portofolio Belum Terbuka', 'Saat ini memegang 100% kas likuid atau belum mengakumulasi saham di bursa.');
                } else {
                    // 1. Hitung Total Nilai Portofolio & Kelompokkan Sektor untuk Pie Chart (Comment 1)
                    let totalPortVal = 0;
                    const sectorMap = {};
                    positions.forEach(p => {
                        let val = Number(p.marketValueRaw || 0);
                        if (!val && p.marketValue) {
                            val = Number(p.marketValue.replace(/[^0-9]/g, '')) || 0;
                        }
                        if (!val) {
                            val = Number(p.quantity || 0) * Number(p.averageCost || 0);
                        }
                        p._numericVal = val;
                        totalPortVal += val;

                        let sec = p.sector || 'Lainnya';
                        if ((sec === 'Lainnya' || !sec) && p.ticker) {
                            if (p.ticker.startsWith('BB') || p.ticker === 'BMRI' || p.ticker === 'ARTO') sec = 'Keuangan';
                            else if (p.ticker === 'ADRO' || p.ticker === 'PGAS' || p.ticker === 'ITMG') sec = 'Energi';
                            else if (p.ticker === 'ANTM' || p.ticker === 'INCO') sec = 'Bahan Baku';
                            else if (p.ticker === 'TLKM' || p.ticker === 'EXCL') sec = 'Infrastruktur';
                            else if (p.ticker === 'UNVR' || p.ticker === 'ICBP' || p.ticker === 'AMRT') sec = 'Konsumen';
                            else if (p.ticker === 'AAPL' || p.ticker === 'MSFT' || p.ticker === 'NVDA') sec = 'Teknologi';
                        }
                        p._sec = sec;
                        sectorMap[sec] = (sectorMap[sec] || 0) + val;
                    });
                    if (totalPortVal <= 0) totalPortVal = 1;

                    // Header & Pie Chart Sektor
                    sCard.innerHTML = `<h3 class="card-title" style="margin-bottom:8px;">Alokasi Sektor Portofolio</h3>`;

                    const secColors = {
                        'Keuangan': '#E3BD7F',
                        'Energi': '#F59E0B',
                        'Konsumen': '#14F195',
                        'Teknologi': '#3B82F6',
                        'Bahan Baku': '#C084FC',
                        'Infrastruktur': '#00E5FF',
                        'Kesehatan': '#EC4899',
                        'Lainnya': '#9E8E75'
                    };
                    const fallbackPalette = ['#E3BD7F', '#14F195', '#3B82F6', '#F59E0B', '#C084FC', '#00E5FF', '#EC4899'];
                    
                    let curDeg = 0;
                    const gradientParts = [];
                    const legendItems = [];
                    let colorIdx = 0;

                    // Sort sectors by percentage descending and filter out 0%
                    const sortedSectors = Object.entries(sectorMap)
                        .map(([sName, sVal]) => [sName, (sVal / totalPortVal) * 100])
                        .filter(([_, sPct]) => sPct > 0.05)
                        .sort((a, b) => b[1] - a[1]);

                    if (!sortedSectors.length) {
                        sortedSectors.push(['Belum Ada Saham', 100]);
                    }

                    for (const [sName, sPct] of sortedSectors) {
                        const sDeg = (sPct / 100) * 360;
                        const col = secColors[sName] || fallbackPalette[colorIdx % fallbackPalette.length];
                        colorIdx++;
                        gradientParts.push(`${col} ${curDeg.toFixed(1)}deg ${(curDeg + sDeg).toFixed(1)}deg`);
                        curDeg += sDeg;
                        legendItems.push(`<li style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;"><span style="display:inline-flex; align-items:center; gap:6px;"><i style="background:${col}; width:10px; height:10px; border-radius:3px; display:inline-block;"></i>${sName}</span><strong style="color:#FFF;">${sPct.toFixed(1)}%</strong></li>`);
                    }

                    const pieRow = node('div');
                    pieRow.style.cssText = 'display:flex; align-items:center; gap:16px; background:var(--surface-raised); border-radius:12px; padding:14px 16px; margin-bottom:14px; border:1px solid var(--border);';
                    pieRow.innerHTML = `
                        <div class="pie" style="background:conic-gradient(${gradientParts.join(', ')}); width:90px; height:90px; border-radius:50%; flex-shrink:0; position:relative; box-shadow:0 4px 12px rgba(0,0,0,0.3);">
                            <div style="position:absolute; inset:20px; border-radius:50%; background:var(--surface-raised); display:flex; align-items:center; justify-content:center; font-size:0.7rem; font-weight:700; color:var(--text);">100%</div>
                        </div>
                        <ul style="list-style:none; padding:0; margin:0; font-size:0.8rem; color:var(--text-secondary); line-height:1.5; flex:1;">
                            ${legendItems.join('')}
                        </ul>
                    `;
                    sCard.append(pieRow);

                    // 2. Daftar Kepemilikan Emiten dengan Persentase Bobot & Saham
                    const listHeader = node('h3', 'card-title', 'Daftar Kepemilikan Saham');
                    listHeader.style.marginBottom = '6px';
                    sCard.append(listHeader);

                    positions.forEach(p => {
                        const portPct = ((p._numericVal || 0) / totalPortVal) * 100;
                        const r = node('div');
                        r.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--divider); min-height:48px;';
                        r.innerHTML = `
                            <div>
                                <div style="display:flex; align-items:center; gap:6px;">
                                    <strong style="color:#FFF; font-size:0.9rem;">${p.ticker}</strong>
                                    <span class="m-tag neutral" style="font-size:0.62rem;">${p._sec}</span>
                                </div>
                                <small style="color:var(--text-muted); font-size:0.7rem;">${Number(p.quantity).toLocaleString('id-ID')} lembar @ Rp ${Number(p.averageCost || 0).toLocaleString('id-ID')}</small>
                            </div>
                            <div style="text-align:right;">
                                <strong style="color:var(--text); font-size:0.9rem; display:block;">${p.marketValue || ''}</strong>
                                <span class="m-tag pos" style="font-size:0.65rem; font-weight:700;">${portPct.toFixed(1)}% Portofolio</span>
                            </div>
                        `;
                        sCard.append(r);
                    });
                }
                contentArea.append(sCard);
            } else if (tabName === 'Bisnis') {
                const bCard = node('section', 'card');
                bCard.append(node('h3', 'card-title', 'Sektor & Bisnis Utama'));
                flowText(bCard, 'Sektor Utama', profile.title || 'Diversifikasi Industri');
                flowText(bCard, 'Strategi Manajemen', profile.style === 'AGRESIF' ? 'Ekspansi berani dengan alokasi saham tinggi' : profile.style === 'KONSERVATIF' ? 'Fokus stabilitas arus kas & dividen defensif' : 'Keseimbangan pertumbuhan modal dan mitigasi risiko');
                flowText(bCard, 'Status Entitas', 'Fokus portofolio pasar modal. Belum mendirikan entitas bisnis operasional langsung.');
                contentArea.append(bCard);
            } else if (tabName === 'Riwayat') {
                // Desain Ulang Timeline Transaksi Elegan (Comment 2)
                const hCard = node('section', 'card');
                hCard.append(node('h3', 'card-title', 'Aktivitas Transaksi Bursa'));
                const recents = profile.recentTransactions || [];
                if (!recents.length) {
                    emptyState(hCard, 'Belum Ada Transaksi', 'Belum ada transaksi di periode berjalan. Menunggu siklus penyesuaian pasar.');
                } else {
                    const tradeList = node('div');
                    tradeList.style.cssText = 'display:flex; flex-direction:column; gap:8px; margin-top:8px;';

                    recents.forEach(t => {
                        const isFee = t.type === 'TRANSACTION_FEE';
                        if (isFee) return; // Disatukan ke dalam entri trading

                        const isBuy = t.type === 'TRADE_BUY' || (t.description || '').toLowerCase().includes('beli');
                        const card = node('div');
                        card.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:10px 12px; border:1px solid var(--border); border-left:4px solid ' + (isBuy ? 'var(--positive)' : 'var(--negative)') + ';';

                        card.innerHTML = `
                            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                                <span class="m-tag ${isBuy ? 'pos' : 'neg'}" style="font-weight:700; font-size:0.65rem;">${isBuy ? '▲ ORDER BELI' : '▼ ORDER JUAL'}</span>
                                <strong style="color:var(--text); font-size:0.9rem;">${t.amount}</strong>
                            </div>
                            <strong style="color:#FFF; font-size:0.86rem; display:block;">${t.description}</strong>
                            <small style="color:var(--text-muted); font-size:0.68rem; margin-top:2px; display:block;">Transaksi Saham Internal Bursa · Terekonsiliasi Sah</small>
                        `;
                        tradeList.append(card);
                    });

                    if (!tradeList.children.length) {
                        recents.forEach(t => {
                            const card = node('div');
                            card.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:10px 12px; border:1px solid var(--border);';
                            card.innerHTML = `
                                <div style="display:flex; justify-content:space-between; align-items:center;">
                                    <strong style="font-size:0.84rem; color:#FFF;">${t.description}</strong>
                                    <strong style="color:var(--gold); font-size:0.86rem;">${t.amount}</strong>
                                </div>
                            `;
                            tradeList.append(card);
                        });
                    }
                    hCard.append(tradeList);
                }
                contentArea.append(hCard);
            }
        };

        tabs.forEach(tab => {
            const btn = node('button', tab === activeTab ? 'btn-primary' : 'btn-secondary', tab);
            btn.dataset.tab = tab;
            btn.onclick = () => renderTab(tab);
            tabContainer.append(btn);
        });

        panel.append(tabContainer, contentArea);
        renderTab('Ringkasan');
    }

    function openMarketBossModal() {
        if (deferViewRead(openMarketBossModal, ...arguments)) return;
        const panel = showFlow('Duel Bos Taipan Pasar');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Tantangan Bos', 'Kalahkan return 4 Bos Taipan untuk meraih hadiah modal tunai dan gelar prestisius.');

        if (!bridge.getMarketBosses) {
            flowText(panel, 'Status', 'Layanan duel bos belum tersedia.');
            return;
        }

        try {
            const bosses = JSON.parse(bridge.getMarketBosses());
            bosses.forEach(b => {
                const card = document.createElement('section');
                card.className = 'card boss-card';
                card.style.cssText = 'margin-bottom:12px; border:1px solid rgba(255, 69, 58, 0.35); background:linear-gradient(135deg, rgba(255, 69, 58, 0.08) 0%, rgba(18, 23, 40, 0.95) 100%);';

                const tierColors = {
                    'EASY': '#14F195',
                    'MEDIUM': '#00E5FF',
                    'HARD': '#FFA000',
                    'FINAL': '#FF453A'
                };
                const color = tierColors[b.tier] || '#FF453A';

                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                        <span class="m-tag" style="background:${color}22; color:${color}; border:1px solid ${color}44; font-weight:700;">${b.tierTitle || b.tier}</span>
                        <span class="m-tag ${b.isDefeated ? 'pos' : b.isActive ? 'warn' : 'neutral'}" style="font-weight:700;">${b.statusLabel}</span>
                    </div>
                    <h3 style="font-size:1.2rem; color:#FFF; font-weight:700; margin:0 0 8px;">${b.name}</h3>
                    
                    <div style="display:grid; grid-template-columns:1fr auto 1fr; gap:6px; align-items:center; text-align:center; padding:8px 6px; background:rgba(0,0,0,0.3); border-radius:10px; margin-bottom:10px; border:1px solid var(--border);">
                        <div>
                            <small style="color:var(--text-muted); font-size:0.68rem; display:block;">CUAN KAMU</small>
                            <strong style="color:var(--positive); font-size:1rem; display:block; margin:2px 0;">${b.playerCurrentReturn}</strong>
                        </div>
                        <div style="font-weight:900; font-size:1rem; color:var(--text-muted);">VS</div>
                        <div>
                            <small style="color:var(--text-muted); font-size:0.68rem; display:block;">CUAN BOS</small>
                            <strong style="color:${color}; font-size:1rem; display:block; margin:2px 0;">${b.bossCurrentReturn}</strong>
                        </div>
                    </div>

                    <div style="display:flex; justify-content:space-between; font-size:0.75rem; color:var(--text-secondary); margin-bottom:6px;">
                        <span>Target Menang: <b style="color:${color};">${b.targetReturn}</b></span>
                        <span>Durasi: <b>${b.durationSessions} Hari Bursa</b></span>
                    </div>
                    <div style="font-size:0.75rem; color:var(--gold); background:rgba(227,189,127,0.1); border-radius:8px; padding:6px 10px;">
                        🎁 <b>Hadiah Kemenangan:</b> ${b.rewardCash}
                    </div>
                `;

                if (!b.isDefeated && !b.isActive) {
                    const challengeBtn = document.createElement('button');
                    challengeBtn.className = 'btn-primary';
                    challengeBtn.style.cssText = 'margin-top:10px; background:linear-gradient(135deg, #FF453A 0%, #D70015 100%); color:#FFF;';
                    challengeBtn.textContent = 'Mulai Duel Lawan ' + b.name;
                    challengeBtn.onclick = () => {
                        try {
                            const res = JSON.parse(bridge.startBossDuel(b.bossId));
                            alert(`Duel melawan ${b.name} dimulai! Kalahkan performa return ${b.targetReturn} dalam ${b.durationSessions} sesi bursa.`);
                            refreshSnapshot();
                            openMarketBossModal();
                        } catch(err) { alert('Gagal memulai duel: ' + err.message); }
                    };
                    card.appendChild(challengeBtn);
                } else if (b.isActive) {
                    const activeNotice = document.createElement('p');
                    activeNotice.style.cssText = 'color:#FFA000; font-size:0.8rem; font-weight:600; margin-top:8px;';
                    activeNotice.textContent = `⚔️ Duel aktif berlangsung! Sisa ${b.remainingSessions} sesi bursa.`;
                    card.appendChild(activeNotice);
                }

                panel.appendChild(card);
            });
        } catch(e) {
            flowText(panel, 'Galat', e.message);
        }
    }

    function openTaxAuditModal() {
        if (deferViewRead(openTaxAuditModal, ...arguments)) return;
        const panel = showFlow('Audit Pajak & Kepatuhan Risiko');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Status Kepatuhan', 'Evaluasi rasio utang & kelayakan diskon pajak dividen.');

        if (!bridge.getTaxAuditStatus) {
            flowText(panel, 'Status', 'Layanan audit risiko belum tersedia.');
            return;
        }

        try {
            const tax = JSON.parse(bridge.getTaxAuditStatus());
            const card = document.createElement('section');
            card.className = 'card';
            card.innerHTML = `
                <h3 style="font-size:1.05rem; color:#FFF; margin-bottom:8px;">Laporan Hasil Audit Kepatuhan</h3>
                <div class="data-row"><span>Peringkat Kepatuhan (Rating)</span><strong style="font-size:1.1rem; color:${tax.complianceRating === 'A' ? 'var(--teal)' : (tax.complianceRating === 'B' ? '#FFA000' : 'var(--negative)')}; font-weight:800;">Grade ${tax.complianceRating}</strong></div>
                <div class="data-row"><span>Rasio Utang terhadap Aset</span><strong>${tax.debtToAssetRatio} (Batas Aman: 40.00%)</strong></div>
                <div class="data-row"><span>Diskon Pajak Dividen</span><strong style="color:var(--teal);">${tax.dividendTaxDiscount}</strong></div>
                <div class="data-row"><span>Status Audit Berjalan</span><strong>${tax.isAuditTriggered ? 'TERKENA AUDIT MENDADAK' : 'Patuh Standar'}</strong></div>
                ${tax.isAuditTriggered ? `<div class="data-row"><span>Denda Penalti Pajak</span><strong style="color:var(--negative);">${tax.penaltyAmount}</strong></div>` : ''}
                <p class="notice" style="margin-top:12px; font-size:0.8rem; line-height:1.4;">${tax.statusMessage}</p>
            `;
            panel.appendChild(card);
        } catch(e) {
            flowText(panel, 'Galat', e.message);
        }
    }

    async function openPortfolioInsuranceModal() {
        if (clockSyncRunning) {
            try { await clockSyncPromise; }
            catch (error) { return; }
        }
        const panel = showFlow('Asuransi Portofolio (Hedging)');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Status Proteksi', 'Polis melindungi kejadian setelah pembelian. Klaim otomatis cair jika indeks anjlok > 5%.');

        if (!bridge.getPortfolioInsuranceStatus) {
            flowText(panel, 'Status', 'Layanan asuransi belum tersedia.');
            return;
        }

        try {
            const ins = JSON.parse(bridge.getPortfolioInsuranceStatus());
            const card = document.createElement('section');
            card.className = 'card';
            if (ins.hasActivePolicy && ins.policy) {
                const pol = ins.policy;
                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                        <span class="eyebrow" style="color:var(--teal); font-weight:700;">STATUS: POLIS AKTIF</span>
                        <span class="badge" style="background:rgba(20, 241, 149, 0.18); color:var(--teal); font-size:0.75rem; font-weight:700;">Proteksi 80%</span>
                    </div>
                    <div class="data-row"><span>ID Polis</span><strong>${pol.policyId}</strong></div>
                    <div class="data-row"><span>Premi Dibayar</span><strong>${pol.premiumPaid}</strong></div>
                    <div class="data-row"><span>Mulai proteksi</span><strong>${pol.purchasedTimestamp ? new Date(pol.purchasedTimestamp).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}) + ' WIB' : 'Polis dari simpanan sebelumnya'}</strong></div>
                    <div class="data-row"><span>Sisa Masa Berlaku</span><strong>${pol.remainingSessions} Sesi Bursa</strong></div>
                    <p class="notice" style="margin-top:10px; font-size:0.8rem;">Klaim mengganti 80% kerugian dari kejadian setelah pembelian, satu kali selama polis aktif.</p>
                `;
                panel.appendChild(card);
            } else {
                // Jika ada polis sebelumnya yang sudah diklaim, tampilkan kartu ringkasan klaim (QR22)
                if (ins.policy && ins.policy.isClaimed) {
                    const pol = ins.policy;
                    const histCard = document.createElement('section');
                    histCard.className = 'card';
                    histCard.style.cssText = 'border-left: 4px solid var(--teal); margin-bottom: 14px; background: rgba(20, 241, 149, 0.06);';
                    const claimTimeStr = pol.claimedTimestamp
                        ? new Date(pol.claimedTimestamp).toLocaleString('id-ID', {timeZone:'Asia/Jakarta'}) + ' WIB'
                        : 'Sesuai catatan transaksi bursa';
                    const claimValStr = pol.claimedAmount || 'Tercairkan ke kas pribadi';
                    histCard.innerHTML = `
                        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                            <span class="eyebrow" style="color:var(--teal); font-weight:700;">STATUS: POLIS SELESAI DIKLAIM</span>
                            <span class="badge" style="background:rgba(20, 241, 149, 0.2); color:var(--teal); font-size:0.75rem; font-weight:700;">✓ Klaim Berhasil</span>
                        </div>
                        <div class="data-row"><span>ID Polis Terakhir</span><strong>${pol.policyId}</strong></div>
                        <div class="data-row"><span>Premi Dibayar</span><strong>${pol.premiumPaid}</strong></div>
                        <div class="data-row"><span>Dana Klaim Dicairkan</span><strong style="color:var(--teal); font-size:1rem;">${claimValStr}</strong></div>
                        <div class="data-row"><span>Waktu Pencairan</span><strong>${claimTimeStr}</strong></div>
                        <p style="font-size:0.78rem; color:var(--text-secondary); margin:8px 0 0 0;">Penggantian klaim 80% kerugian crash pasar telah dikreditkan ke saldo kas pribadi Anda.</p>
                    `;
                    panel.appendChild(histCard);
                }

                card.innerHTML = `
                    <h3 style="font-size:1.05rem; color:#FFF; margin-bottom:8px;">${ins.policy && ins.policy.isClaimed ? 'Pengajuan Polis Asuransi Berikutnya' : 'Pengajuan Polis Asuransi Baru'}</h3>
                    <div class="data-row"><span>Cakupan Penggantian</span><strong>80% dari Total Kerugian Crash</strong></div>
                    <div class="data-row"><span>Biaya Premi</span><strong>1.0% dari Nilai Portofolio (Min Rp 500.000)</strong></div>
                    <div class="data-row"><span>Masa Perlindungan</span><strong>5 Sesi Bursa Mendatang</strong></div>
                `;
                const buyPolBtn = document.createElement('button');
                buyPolBtn.className = 'btn-primary';
                buyPolBtn.style.marginTop = '12px';
                buyPolBtn.textContent = 'Beli Polis Asuransi Portofolio (5 Sesi)';
                buyPolBtn.onclick = () => {
                    try {
                        const res = JSON.parse(bridge.purchasePortfolioInsurance(5));
                        if (res.success) {
                            showGameToast('success', 'Asuransi Aktif', 'Polis asuransi portofolio lindung nilai 80% berhasil dibeli.');
                            refreshSnapshot();
                            openPortfolioInsuranceModal();
                        } else {
                            showGameToast('info', 'Pembelian Gagal', res.message || 'Gagal membeli polis.');
                        }
                    } catch(err) { showGameToast('info', 'Galat Asuransi', err.message); }
                };
                card.appendChild(buyPolBtn);
                panel.appendChild(card);
            }
        } catch(e) {
            flowText(panel, 'Galat', e.message);
        }
    }

    function executeBailoutAction() {
        try {
            if (!bridge.previewTurnaroundBailout) throw new Error('Pratinjau fase pemulihan belum tersedia.');
            const preview = JSON.parse(bridge.previewTurnaroundBailout());
            if (!preview.eligible) {
                alert(`Fase pemulihan belum tersedia. ${preview.reason}`);
                return;
            }
            const auctionLines = (preview.auctionItems || []).map(item => `• ${item.name}: ${item.estimatedValue}`).join('\n');
            const auctionSummary = auctionLines || '• Tidak ada koleksi layak lelang';
            const confirmation = `Pratinjau pemulihan insolvensi\nKas: ${preview.cash}\nKekayaan bersih: ${preview.netWorth}\nUtang: ${preview.totalDebt}\nPerkiraan hasil lelang: ${preview.estimatedAuctionProceeds}\n\nKoleksi yang akan dilelang:\n${auctionSummary}\n\n${preview.warning}\nKonsultan menggunakan jadwal ulang 30 hari untuk pinjaman tenor dan aturan restrukturisasi margin yang berlaku. Lanjutkan?`;
            if (!confirm(confirmation)) return;
            const reqId = 'BAILOUT-' + Date.now();
            const res = JSON.parse(bridge.executeTurnaroundBailout ? bridge.executeTurnaroundBailout(reqId) : '{"success":false,"message":"Layanan belum tersedia"}');
            if (res.success) {
                alert(`Turnaround selesai. ${res.auctionedCollections} koleksi dilelang; hasil ${res.auctionProceeds} dipakai membayar utang. Tidak ada hibah kas. Reputasi turun ${res.reputationPenalty} poin.`);
                refreshSnapshot();
                if (currentTab === 'aset') loadAsetView();
            } else {
                alert('Restrukturisasi belum dapat diproses: ' + (res.message || 'Periksa kondisi keuangan Anda'));
            }
        } catch(e) { alert('Galat restrukturisasi: ' + e.message); }
    }

    function openCustomFundBuilderModal() {
        if (deferViewRead(openCustomFundBuilderModal, ...arguments)) return;
        const panel = showFlow('Meracik Reksa Dana Kustom');
        flowText(panel, 'Rekayasa Portofolio Mandiri', 'Rancang alokasi aset campuran (Saham, Komoditas, Kripto, Kas) dan terbitkan unit reksa dana untuk menarik dana kelolaan nasabah.');

        const card = node('section', 'card');
        card.innerHTML = `
            <h3 style="font-size:1.05rem; color:#FFF; margin-bottom:10px;">Komposisi Alokasi Aset (Total 100%)</h3>
            <label for="fund-name-input">Nama Produk Reksa Dana</label>
            <input id="fund-name-input" class="input-field" type="text" value="Nusantara Racikan Mandiri" style="margin-bottom:12px;">

            <div class="data-row"><span>Saham Ekuitas (%)</span><input id="alloc-eq" class="input-field" type="number" value="40" style="max-width:100px;"></div>
            <div class="data-row"><span>Komoditas Emas (%)</span><input id="alloc-comm" class="input-field" type="number" value="30" style="max-width:100px;"></div>
            <div class="data-row"><span>Aset Kripto (%)</span><input id="alloc-crypto" class="input-field" type="number" value="20" style="max-width:100px;"></div>
            <div class="data-row"><span>Cadangan Kas (%)</span><input id="alloc-cash" class="input-field" type="number" value="10" style="max-width:100px;"></div>

            <div id="alloc-bar-container" style="margin-top:14px; padding:12px; background:rgba(255,255,255,0.03); border-radius:12px; border:1px solid rgba(255,255,255,0.08);">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                    <span style="font-size:0.8rem; color:var(--text-muted);">DIAGRAM ALOKASI PORTOFOLIO</span>
                    <strong id="alloc-total-label" style="font-size:0.85rem; color:var(--teal);">Total: 100%</strong>
                </div>
                <div id="alloc-preview-bar" style="display:flex; height:20px; border-radius:8px; overflow:hidden;">
                    <span id="bar-eq" style="background:var(--teal); width:40%;" title="Saham 40%"></span>
                    <span id="bar-comm" style="background:var(--gold); width:30%;" title="Komoditas 30%"></span>
                    <span id="bar-crypto" style="background:#9945FF; width:20%;" title="Kripto 20%"></span>
                    <span id="bar-cash" style="background:#71819A; width:10%;" title="Kas 10%"></span>
                </div>
                <div id="alloc-legend" style="display:flex; justify-content:space-between; font-size:0.68rem; color:var(--text-muted); margin-top:6px;">
                    <span id="lbl-eq" style="color:var(--teal);">■ Saham 40%</span>
                    <span id="lbl-comm" style="color:var(--gold);">■ Emas 30%</span>
                    <span id="lbl-crypto" style="color:#C4A1FF;">■ Kripto 20%</span>
                    <span id="lbl-cash" style="color:#A0AEC0;">■ Kas 10%</span>
                </div>
            </div>

            <button id="btn-balance-cash" type="button" class="btn-secondary" style="margin-top:8px; width:100%; min-height:40px; font-size:0.8rem;">⚖️ Seimbangkan Otomatis ke Kas</button>
            <button id="btn-create-custom-fund" class="btn-primary" style="margin-top:10px;">Terbitkan Reksa Dana Kustom</button>
        `;
        panel.appendChild(card);

        // Daftar produk yang sudah diterbitkan
        if (bridge.getCustomMutualFunds) {
            try {
                const funds = JSON.parse(bridge.getCustomMutualFunds());
                if (funds && funds.length) {
                    const listCard = node('section', 'card');
                    listCard.style.marginTop = '12px';
                    listCard.append(node('h3', '', `Reksa Dana Kustom Terbit (${funds.length} Produk)`));
                    funds.forEach(f => {
                        const row = node('div', 'data-row');
                        row.append(
                            node('div', '', `${f.fundName} (Saham ${f.equityWeightPct}% · Emas ${f.commodityWeightPct}% · Kripto ${f.cryptoWeightPct}% · Kas ${f.cashWeightPct}%)`),
                            node('strong', '', f.totalAum || 'Rp 25.000.000')
                        );
                        listCard.append(row);
                    });
                    panel.appendChild(listCard);
                }
            } catch(e) {}
        }

        setTimeout(() => {
            const inEq = document.getElementById('alloc-eq');
            const inComm = document.getElementById('alloc-comm');
            const inCrypto = document.getElementById('alloc-crypto');
            const inCash = document.getElementById('alloc-cash');
            const totalLbl = document.getElementById('alloc-total-label');
            const barEq = document.getElementById('bar-eq');
            const barComm = document.getElementById('bar-comm');
            const barCrypto = document.getElementById('bar-crypto');
            const barCash = document.getElementById('bar-cash');
            const lblEq = document.getElementById('lbl-eq');
            const lblComm = document.getElementById('lbl-comm');
            const lblCrypto = document.getElementById('lbl-crypto');
            const lblCash = document.getElementById('lbl-cash');
            const btnBalance = document.getElementById('btn-balance-cash');

            const updateAllocUI = () => {
                const eq = Math.max(0, Number(inEq.value) || 0);
                const comm = Math.max(0, Number(inComm.value) || 0);
                const crypto = Math.max(0, Number(inCrypto.value) || 0);
                const cash = Math.max(0, Number(inCash.value) || 0);
                const total = eq + comm + crypto + cash;
                
                if (totalLbl) {
                    totalLbl.textContent = `Total: ${total}%`;
                    totalLbl.style.color = (Math.abs(total - 100) < 0.1) ? 'var(--teal)' : 'var(--negative)';
                }
                const base = total > 0 ? total : 100;
                if (barEq) barEq.style.width = `${(eq / base) * 100}%`;
                if (barComm) barComm.style.width = `${(comm / base) * 100}%`;
                if (barCrypto) barCrypto.style.width = `${(crypto / base) * 100}%`;
                if (barCash) barCash.style.width = `${(cash / base) * 100}%`;
                if (lblEq) lblEq.textContent = `■ Saham ${eq}%`;
                if (lblComm) lblComm.textContent = `■ Emas ${comm}%`;
                if (lblCrypto) lblCrypto.textContent = `■ Kripto ${crypto}%`;
                if (lblCash) lblCash.textContent = `■ Kas ${cash}%`;
            };

            [inEq, inComm, inCrypto, inCash].forEach(inp => {
                if (inp) inp.addEventListener('input', updateAllocUI);
            });

            if (btnBalance) {
                btnBalance.onclick = () => {
                    const eq = Math.max(0, Number(inEq.value) || 0);
                    const comm = Math.max(0, Number(inComm.value) || 0);
                    const crypto = Math.max(0, Number(inCrypto.value) || 0);
                    const neededCash = Math.max(0, 100 - (eq + comm + crypto));
                    inCash.value = neededCash;
                    updateAllocUI();
                };
            }

            const btn = document.getElementById('btn-create-custom-fund');
            if (btn) {
                btn.onclick = () => {
                    const name = document.getElementById('fund-name-input').value.trim();
                    const eq = Number(document.getElementById('alloc-eq').value) || 0;
                    const comm = Number(document.getElementById('alloc-comm').value) || 0;
                    const crypto = Number(document.getElementById('alloc-crypto').value) || 0;
                    const cash = Number(document.getElementById('alloc-cash').value) || 0;
                    if (Math.abs(eq + comm + crypto + cash - 100) > 0.1) {
                        alert('Total alokasi harus persis 100%! Gunakan tombol Seimbangkan Otomatis ke Kas.');
                        return;
                    }
                    try {
                        const payload = { fundName: name, equityWeightPct: eq, commodityWeightPct: comm, cryptoWeightPct: crypto, cashWeightPct: cash, aum: "25000000" };
                        const res = JSON.parse(bridge.createCustomMutualFund(JSON.stringify(payload)));
                        if (res.success === false) {
                            alert('Gagal menerbitkan: ' + (res.message || 'Alokasi atau saldo tidak memenuhi syarat.'));
                            return;
                        }
                        alert(`Reksa dana kustom ${res.fundName || name} berhasil diterbitkan dengan dana kelolaan awal ${res.totalAum || 'Rp 25.000.000'}!`);
                        refreshSnapshot();
                        openCustomFundBuilderModal();
                    } catch(err) { alert('Gagal menerbitkan: ' + err.message); }
                };
            }
        }, 100);
    }

    function openTransactionHistoryModal(selectedAccountId = null, view = '') {
        if (deferViewRead(openTransactionHistoryModal, ...arguments)) return;
        const title = view === 'sales' ? 'Riwayat Penjualan Saham' : view === 'cash' ? 'Arus Kas' : 'Linimasa Portofolio';
        const panel = showFlow(title);
        const accountId = selectedAccountId || currentAccount?.id || latestSnapshot?.personalAccount?.id;
        const accounts = latestSnapshot?.tradingAccounts || [];
        const state = {kind:'Semua',query:'',period:'all',from:'',to:'',view};
        function render(scroll = 0, focusKey = null) {
            const target = flowPanel === panel && panel.isConnected ? panel : showFlow(title);
            if (accounts.length > 1 && !target.querySelector('.timeline-account')) {
                const account = node('select','input-field timeline-account');
                account.setAttribute('aria-label','Akun riwayat');
                accounts.forEach(item => account.append(new Option(item.name,item.id)));
                account.value = accountId;
                account.onchange = () => openTransactionHistoryModal(account.value,view);
                target.append(account);
            }
            target.querySelector('.portfolio-timeline')?.remove();
            target.append(portfolioTimeline(accountId, state, (offset,key) => render(offset,key)));
            restoreTimelineScroll(target.closest('.flow-page'),scroll,focusKey);
        }
        render();
    }

    function restoreTimelineScroll(container, offset, key) {
        if (!container) return;
        if (key) container.querySelector(`[data-activity-key="${CSS.escape(key)}"]`)?.focus({preventScroll:true});
        container.scrollTop = offset;
    }

    function formatOrderLimitPrice(order) {
        return order.type === 'LIMIT' && order.limitPriceRaw != null
            ? formatMoney(order.limitPriceRaw, order.currency) + ' / saham' : null;
    }

    function openStoredOrder(order, returnTo = null) {
        activeRequestId = order.requestId;
        orderDraft = null;
        orderPreview = null;
        showOrderReceipt(order, false, returnTo);
    }

    function portfolioTimeline(accountId, state, reopen) {
        const filterable = state !== null;
        state ??= {kind:'Semua',query:'',period:'all'};
        const card = node('section','card portfolio-timeline');
        if (state.view) card.classList.add('review-register', 'review-register-' + state.view);
        else card.append(node('h2','card-title','Aktivitas terbaru'));
        let events;
        try {
            const orders = bridgeResult('getOrders', accountId, false).filter(order => order.success);
            const ledger = bridgeResult('getLedger', accountId);
            events = [];
            for (const order of orders) {
                const code = order.instrumentId;
                const quantity = Number(order.filledQuantity);
                if (quantity > 0) events.push({key:'trade-' + order.requestId, kind:'Transaksi', order, code,
                    label:order.side === 'SELL' ? 'Jual saham' : 'Beli saham', timestamp:order.lastExecutionAt ?? order.createdAt,
                    timeLabel:order.lastExecutionAt != null ? 'Eksekusi terakhir' : 'Diajukan',
                    value:order.executionDataComplete ? formatMoney(order.filledValueRaw,order.currency) : 'Data tidak lengkap',
                    pnl:order.realizedNetPnlRaw == null ? null : formatMoney(order.realizedNetPnlRaw,order.currency)});
                if (['FILLED','CANCELLED','EXPIRED','REJECTED'].includes(order.status))
                    events.push({key:'order-' + order.requestId, kind:'Order Selesai', order, code,
                        label:formatOrderStatus(order.status), timestamp:order.completedAt,
                        timeLabel:order.completedAt == null ? 'Tanggal selesai tidak tersedia' : 'Selesai',
                        value:quantity > 0 && !order.executionDataComplete ? 'Data tidak lengkap' : formatOrderLimitPrice(order)});
            }
            // Ledger mutations do not carry a proven order reference. List them independently.
            for (const entry of ledger) {
                const trade = ['TRADE_BUY','TRADE_SELL'].includes(entry.type);
                events.push({key:'ledger-' + entry.id,kind:'Mutasi Dana',entry,
                    code:'', label:trade ? 'Mutasi ' + (entry.credit ? 'jual' : 'beli') : entry.type === 'TRANSACTION_FEE' ? 'Biaya transaksi' : (entry.description || entry.type),
                    timestamp:entry.timestamp,value:(entry.credit ? '+' : '−') + ' ' + entry.amount});
            }
            events.sort((a,b) => (b.timestamp || 0) - (a.timestamp || 0));
        } catch (error) {
            emptyState(card,'Aktivitas belum dimuat',error.message);
            return card;
        }
        const today = gameDateKey(latestSnapshot.clock.timestamp);
        const list = node('div','timeline-events');
        let dates;
        let dateError;
        const dateFields = [];
        if (filterable) {
            const filters = node('div','timeline-filters');
            const search = node('input','input-field'); search.type = 'search';
            search.setAttribute('aria-label','Cari aktivitas'); search.placeholder = 'Cari emiten atau aktivitas'; search.value = state.query;
            const category = node('select','input-field'); category.setAttribute('aria-label','Jenis aktivitas');
            ['Semua','Transaksi','Order Selesai','Mutasi Dana'].forEach(label => category.append(new Option(label)));
            category.value = state.kind;
            const period = node('select','input-field'); period.setAttribute('aria-label','Periode kalender game');
            const periods = [['all','Semua waktu'],['today','Hari ini'],['mtd','Sejak awal bulan'],['month','1 bulan terakhir'],['quarter','3 bulan terakhir'],['ytd','Sejak awal tahun'],['year','1 tahun terakhir'],['three','3 tahun terakhir'],['custom','Rentang kustom']];
            periods.forEach(([value,label]) => period.append(new Option(label,value)));
            period.value = state.period;
            dates = node('div','timeline-filters');
            dateError = node('p','negative timeline-date-error');
            dateError.id = 'timeline-date-error';
            dateError.setAttribute('role','alert');
            dateError.hidden = true;
            for (const [key,label] of [['from','Dari tanggal'],['to','Sampai tanggal']]) {
                const field = node('label','',label);
                const input = node('input','input-field'); input.type = 'date'; input.value = state[key] ?? today;
                input.max = today;
                input.onchange = () => { state[key] = input.value; render(); };
                dateFields.push(input);
                field.append(input); dates.append(field);
            }
            filters.append(search,category,period);
            if (state.view) category.hidden = true;
            card.append(filters,dates,dateError);
            search.oninput = () => { state.query = search.value; render(); };
            category.onchange = () => { state.kind = category.value; render(); };
            period.onchange = () => { state.period = period.value; render(); };
        }
        card.append(list);
        const dateLabel = new Intl.DateTimeFormat('id-ID',{dateStyle:'medium',timeZone:'Asia/Jakarta'});
        const timestampLabel = new Intl.DateTimeFormat('id-ID',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Jakarta'});
        function bounds() {
            if (state.period === 'custom') return [state.from ?? today,state.to ?? today];
            if (state.period === 'all') return ['',today];
            if (state.period === 'mtd') return [today.slice(0,7) + '-01',today];
            if (state.period === 'ytd') return [today.slice(0,4) + '-01-01',today];
            const months = {today:0,month:1,quarter:3,year:12,three:36}[state.period];
            const start = new Date(today + 'T12:00:00Z');
            const day = start.getUTCDate();
            start.setUTCDate(1);
            start.setUTCMonth(start.getUTCMonth() - months);
            const monthEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1,0)).getUTCDate();
            start.setUTCDate(Math.min(day,monthEnd));
            return [start.toISOString().slice(0,10),today];
        }
        function render() {
            if (dates) dates.hidden = state.period !== 'custom';
            list.replaceChildren();
            let lastDay = '';
            const totals = new Map();
            const [from,to] = bounds();
            const custom = state.period === 'custom';
            const [fromFuture, toFuture] = dateFields.map(input => custom && input.validity.rangeOverflow);
            const invalid = [custom && (!from || fromFuture), custom && (!to || toFuture)];
            const reversed = custom && !invalid.some(Boolean) && dateFields[0].valueAsNumber > dateFields[1].valueAsNumber;
            if (dateError) {
                const messages = [];
                if (custom && (!from || !to)) messages.push(!from && !to ? 'Isi tanggal Dari dan Sampai.' : !from ? 'Isi tanggal Dari.' : 'Isi tanggal Sampai.');
                if (fromFuture || toFuture) {
                    const fields = fromFuture && toFuture ? 'Dari dan Sampai' : fromFuture ? 'Dari' : 'Sampai';
                    messages.push('Pilih tanggal ' + fields + ' paling lambat ' + dateLabel.format(new Date(today + 'T00:00:00+07:00')) + ' (hari game).');
                }
                if (reversed) messages.push('Tanggal Dari harus sama dengan atau sebelum tanggal Sampai.');
                const message = messages.length ? messages.join(' ') + (state.view === 'cash' ? ' Daftar mutasi dan rekap belum ditampilkan.' : ' Daftar aktivitas belum ditampilkan.') : '';
                if (dateError.textContent !== message) dateError.textContent = message;
                dateError.hidden = !message;
                dateFields.forEach((input,index) => {
                    input.required = custom;
                    if (invalid[index] || reversed) {
                        input.setAttribute('aria-invalid','true');
                        input.setAttribute('aria-describedby',dateError.id);
                    } else {
                        input.removeAttribute('aria-invalid');
                        input.removeAttribute('aria-describedby');
                    }
                });
            }
            if (invalid.some(Boolean) || reversed) return;
            const query = state.query.trim().toLocaleLowerCase('id-ID');
            for (const event of events) {
                const day = event.timestamp != null ? gameDateKey(event.timestamp) : '';
                if (day < from || day > to || (!day && state.period !== 'all')) continue;
                if (state.kind !== 'Semua' && state.kind !== event.kind) continue;
                if (state.view === 'sales' && (event.kind !== 'Transaksi' || event.order.side !== 'SELL')) continue;
                if (state.view === 'cash' && event.kind !== 'Mutasi Dana') continue;
                if (!(event.code + ' ' + event.label + ' ' + (event.entry?.description || '')).toLocaleLowerCase('id-ID').includes(query)) continue;
                if (state.view === 'cash') {
                    const {currency, amountMinorUnits, credit} = event.entry;
                    const bucket = totals.get(currency) || [0n,0n];
                    const direction = credit ? 0 : 1;
                    if (typeof amountMinorUnits !== 'string' || !/^\d+$/.test(amountMinorUnits)) bucket[direction] = null;
                    else if (bucket[direction] !== null) bucket[direction] += BigInt(amountMinorUnits);
                    totals.set(currency,bucket);
                }
                if (day !== lastDay || !list.childElementCount) {
                    list.append(node('h3','timeline-date',day ? dateLabel.format(new Date(event.timestamp)) : 'Tanggal tidak tersedia'));
                    lastDay = day;
                }
                const row = node('button','timeline-row');
                row.type = 'button'; row.dataset.activityKey = event.key;
                const identity = node('span');
                identity.append(node('strong','',[event.code,event.label].filter(Boolean).join(' · ')),
                    node('small','', [event.kind,event.timeLabel,event.timestamp != null ? new Date(event.timestamp).toLocaleTimeString('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit'}) : null].filter(Boolean).join(' · ')));
                const value = node('span','',event.value || 'Lihat rincian');
                if (event.pnl) value.append(node('small','','Hasil bersih ' + event.pnl));
                if (event.order?.filledQuantity > 0 && event.order.executionDataComplete && !event.order.feeDataAvailable)
                    value.append(node('small','','Biaya · Data tidak lengkap'));
                row.append(identity,value);
                row.onclick = () => {
                    const scroller = card.closest('.flow-page') || document.querySelector('.app-scroll');
                    const scroll = scroller.scrollTop;
                    const back = () => reopen(scroll,event.key);
                    if (event.order) { openStoredOrder(event.order,back); return; }
                    const details = showFlow('Rincian mutasi dana');
                    details.returnTo = back;
                    flowText(details,'Akun',event.entry.accountName || 'Nama akun tidak tersedia');
                    flowText(details,'Mata uang',event.entry.currency || 'Mata uang tidak tersedia');
                    flowText(details,'Aktivitas',event.entry.description || event.label);
                    flowText(details,'Jumlah',event.value);
                    flowText(details,'Saldo setelah mutasi',event.entry.balanceAfter);
                    if (event.timestamp != null) flowText(details,'Waktu mutasi',timestampLabel.format(new Date(event.timestamp)) + ' WIB');
                    flowText(details,'Referensi mutasi',event.entry.requestId);
                };
                list.append(row);
            }
            if (totals.size) {
                const summary = node('section','review-cash-summary');
                summary.append(node('h2','card-title','Rekap arus kas'));
                for (const [currency,[incoming,outgoing]] of totals) {
                    const show = amount => {
                        if (currency === 'IDR') return 'Rp ' + amount.toLocaleString('id-ID');
                        return '$' + (amount / 100n).toLocaleString('en-US') + '.' + String(amount % 100n).padStart(2,'0');
                    };
                    const group = node('section','review-currency');
                    group.append(node('h3','',currency));
                    const metrics = node('dl','review-metrics');
                    for (const [label,amount,style] of [['Pemasukan',incoming,'positive'],['Pengeluaran',outgoing,'negative']]) {
                        const metric = node('div');
                        metric.append(node('dt','',label + ' ' + currency),
                            node('dd',amount === null ? 'muted' : style,amount === null ? 'Data tidak lengkap' : show(amount)));
                        metrics.append(metric);
                    }
                    group.append(metrics);
                    summary.append(group);
                }
                list.prepend(summary);
            }
            if (!list.childElementCount) emptyState(list,'Tidak ada aktivitas',filterable ? 'Coba ubah jenis, periode, atau pencarian.' : 'Aktivitas akun akan tampil di sini.');
        }
        render();
        return card;
    }

    let activePortfolioPanel = '';
    let portfolioTimelineAccount = null;
    function renderPortfolioActivity(accountId, portfolio, positions) {
        const existing = document.getElementById('portfolio-workspace');
        existing?.remove();
        if (portfolioTimelineAccount !== accountId) {
            portfolioTimelineAccount = accountId;
            activePortfolioPanel = '';
        }
        const workspace = node('section'); workspace.id = 'portfolio-workspace';
        const controls = node('div','portfolio-panel-controls');
        const inline = node('div','card'); inline.id = 'portfolio-inline-panel';
        const buttons = new Map();
        for (const label of ['Posisi','Order Aktif','Kinerja']) {
            const button = node('button','btn-secondary',label);
            button.type = 'button'; button.setAttribute('aria-controls',inline.id);
            buttons.set(label,button); controls.append(button);
            button.onclick = () => {
                activePortfolioPanel = activePortfolioPanel === label ? '' : label;
                renderInline();
            };
        }
        workspace.append(controls,inline);
        positions.before(workspace);
        function renderInline() {
            buttons.forEach((button,label) => button.setAttribute('aria-expanded',String(label === activePortfolioPanel)));
            // Positions stay in the DOM for the shared live updater.
            inline.append(positions);
            [...inline.children].filter(child => child !== positions).forEach(child => child.remove());
            positions.hidden = activePortfolioPanel !== 'Posisi';
            inline.hidden = !activePortfolioPanel;
            if (activePortfolioPanel === 'Kinerja') {
                const metrics = node('div','performance-overview');
                flowText(metrics,'Nilai aset akun',portfolio?.netWorth);
                inline.append(metrics);
                for (const metric of [
                    {title:'Laba/rugi berjalan', value:portfolio?.totalUnrealizedPnL,
                        help:'Selisih nilai pasar dan modal posisi yang masih kamu pegang.',
                        link:'Lihat posisi saat ini', run:() => buttons.get('Posisi').click()},
                    {title:'Laba/rugi terealisasi', value:portfolio?.totalRealizedPnL,
                        help:'Akumulasi hasil penjualan yang sudah terjadi, sebelum biaya. Rincian transaksi menunjukkan biaya dan hasil bersih jika datanya lengkap.',
                        link:'Buka riwayat penjualan', run:() => openTransactionHistoryModal(accountId,'sales')}
                ]) {
                    if (metric.value == null) continue;
                    const item = node('details','performance-metric');
                    const header = node('summary','performance-metric-title');
                    header.append(node('span','',metric.title),node('strong','',metric.value));
                    item.append(header,node('p','caption',metric.help));
                    flowButton(item,metric.link,metric.run);
                    inline.append(item);
                }
                flowButton(inline,'Lihat pemasukan dan pengeluaran',() => openTransactionHistoryModal(accountId,'cash'));
            }
            if (activePortfolioPanel === 'Order Aktif') {
                try {
                    const orders = bridgeResult('getOrders',accountId,true);
                    if (!orders.length) emptyState(inline,'Tidak ada order aktif','Order yang masih berjalan akan tampil di sini.');
                    for (const order of orders) {
                        const row = node('article','portfolio-active-order');
                        const button = node('button','portfolio-active-order-link');
                        button.type = 'button';
                        button.dataset.activityKey = order.requestId;
                        const marker = node('span','portfolio-order-marker','◇');
                        marker.setAttribute('aria-hidden','true');
                        const details = node('span','portfolio-order-details');
                        const side = order.side === 'SELL' ? 'Jual' : 'Beli';
                        const held = order.side === 'BUY' && order.orderCashHeldRaw != null
                            ? ' · Tertahan ' + formatMoney(order.orderCashHeldRaw,order.currency) : '';
                        details.append(node('strong','',order.instrumentId.split(':').pop()),
                            node('small','',side + ' · ' + formatOrderStatus(order.status) + held),
                            node('small','',`Diajukan ${order.quantity} · Terisi ${order.filledQuantity} saham`));
                        const value = node('span','portfolio-order-value',
                            formatOrderLimitPrice(order)?.replace(' / ', '/') || (order.type === 'LIMIT' ? 'Harga limit tidak tersedia' : order.type));
                        const chevron = node('span','','›');
                        chevron.setAttribute('aria-hidden','true');
                        button.append(marker,details,value,chevron);
                        button.onclick = () => {
                            const scroller = document.querySelector('.app-scroll');
                            const scroll = scroller.scrollTop;
                            openStoredOrder(order,() => {
                                renderInline();
                                restoreTimelineScroll(scroller,scroll,order.requestId);
                                if (!inline.querySelector('[data-activity-key="' + CSS.escape(order.requestId) + '"]'))
                                    buttons.get('Order Aktif').focus({preventScroll:true});
                            });
                        };
                        row.append(button);
                        inline.append(row);
                    }
                } catch (error) { flowText(inline,'Order belum dimuat',error.message); }
                const timeline = portfolioTimeline(accountId,null,(scroll,key) => {
                    renderInline();
                    restoreTimelineScroll(document.querySelector('.app-scroll'),scroll,key);
                });
                timeline.classList.remove('card');
                inline.append(timeline);
            }
        }
        renderInline();
    }

    function profileAvatarPath(profile) {
        const id = /^AVATAR-(00[1-9])$/.exec(profile.equippedAvatar || '');
        return profile.avatarPath || `img/avatars/avatar_${id ? id[1] : '001'}.webp`;
    }

    function renderHeaderAvatar(profile) {
        const mark = document.querySelector('#btn-settings .brand-mark');
        if (!mark) return;
        let image = mark.querySelector('img');
        if (!image) {
            image = node('img'); image.alt = ''; image.hidden = true;
            image.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:inherit;';
            const fallback = mark.querySelector('svg');
            image.onload = () => { image.hidden = false; if (fallback) fallback.style.display = 'none'; };
            image.onerror = () => { image.hidden = true; if (fallback) fallback.style.display = ''; };
            mark.append(image);
        }
        const path = profileAvatarPath(profile);
        if (image.getAttribute('src') !== path) image.src = path;
    }

    function openAvatarPickerModal(activeTab = 'avatar', changedAvatarId = null) {
        if (deferViewRead(openAvatarPickerModal, ...arguments)) return;
        const panel = showFlow('Kustomisasi Avatar & Bingkai');
        flowText(panel, 'Koleksi Kosmetik Profil', 'Pilih ikon avatar dan bingkai ornamen untuk memperindah profil trader Anda.');

        const navWrap = document.createElement('div');
        navWrap.style.cssText = 'display:flex; gap:8px; margin-bottom:12px;';
        const tabAvatarBtn = node('button', `subtab-pill ${activeTab === 'avatar' ? 'active' : ''}`, '🧑‍💼 Avatar Profil');
        tabAvatarBtn.type = 'button';
        const tabFrameBtn = node('button', `subtab-pill ${activeTab === 'frame' ? 'active' : ''}`, '🖼️ Bingkai Ornamen');
        tabFrameBtn.type = 'button';
        navWrap.append(tabAvatarBtn, tabFrameBtn);
        panel.append(navWrap);

        const content = document.createElement('div');
        panel.append(content);

        tabAvatarBtn.onclick = () => openAvatarPickerModal('avatar');
        tabFrameBtn.onclick = () => openAvatarPickerModal('frame');

        if (activeTab === 'avatar') {
            const grid = document.createElement('div');
            grid.style.cssText = 'display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin-top:6px;';

            const avatars = [
                { id: 'AVATAR-001', name: 'Trader Muda', icon: '🧑‍💼', file: 'img/avatars/avatar_001.webp' },
                { id: 'AVATAR-002', name: 'Analis Riset', icon: '👩‍💼', file: 'img/avatars/avatar_002.webp' },
                { id: 'AVATAR-003', name: 'Eksekutif Top', icon: '👨‍💼', file: 'img/avatars/avatar_003.webp' },
                { id: 'AVATAR-004', name: 'Taipan Saham', icon: '👑', file: 'img/avatars/avatar_004.webp' },
                { id: 'AVATAR-005', name: 'Algo Trader', icon: '⚡', file: 'img/avatars/avatar_005.webp' },
                { id: 'AVATAR-006', name: 'Manajer Dana', icon: '💼', file: 'img/avatars/avatar_006.webp' },
                { id: 'AVATAR-007', name: 'Konglomerat', icon: '🏛️', file: 'img/avatars/avatar_007.webp' },
                { id: 'AVATAR-008', name: 'Sultan Emas', icon: '💎', file: 'img/avatars/avatar_008.webp' },
                { id: 'AVATAR-009', name: 'Banker Senior', icon: '🏦', file: 'img/avatars/avatar_009.webp' }
            ];

            let curEquipped = 'AVATAR-001';
            try {
                if (bridge.getPlayerProfile) {
                    const prof = JSON.parse(bridge.getPlayerProfile());
                    if (prof.equippedAvatar) curEquipped = prof.equippedAvatar;
                    else if (prof.avatarId) curEquipped = 'AVATAR-' + String(prof.avatarId).padStart(3, '0');
                }
            } catch(e) {}

            avatars.forEach(av => {
                const isCur = av.id === curEquipped;
                const card = document.createElement('button');
                card.type = 'button';
                card.className = 'card avatar-select-btn';
                card.dataset.avatarId = av.id;
                card.setAttribute('aria-label', `Pasang avatar ${av.name}${isCur ? ' (Sudah Terpasang)' : ''}`);
                card.setAttribute('aria-pressed', String(isCur));
                card.style.cssText = `background:var(--surface-raised); border:2px solid ${isCur ? 'var(--gold)' : 'var(--border)'}; border-radius:12px; padding:10px 4px; text-align:center; cursor:pointer; display:flex; flex-direction:column; align-items:center; gap:6px; transition:all 0.15s ease; width:100%; box-sizing:border-box; color:inherit; font:inherit;`;

                const img = document.createElement('img');
                img.src = av.file;
                img.style.cssText = 'width:56px; height:56px; border-radius:50%; object-fit:cover; border:2px solid var(--border);';
                img.onerror = () => {
                    img.style.display = 'none';
                    fallbackIcon.style.display = 'grid';
                };

                const fallbackIcon = document.createElement('div');
                fallbackIcon.style.cssText = 'width:56px; height:56px; border-radius:50%; background:rgba(227,189,127,0.15); display:none; place-items:center; font-size:1.6rem; border:2px solid var(--border);';
                fallbackIcon.textContent = av.icon;

                const name = document.createElement('strong');
                name.style.cssText = 'font-size:0.74rem; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; width:100%;';
                name.textContent = av.name;

                const badge = document.createElement('span');
                badge.className = 'm-tag ' + (isCur ? 'pos' : 'neutral');
                badge.style.fontSize = '0.62rem';
                badge.textContent = isCur ? '✓ Terpasang' : 'Pasang';

                card.append(img, fallbackIcon, name, badge);

                card.onclick = async () => {
                    card.disabled = true;
                    try {
                        if (clockSyncRunning) await clockSyncPromise;
                        if (!card.isConnected) return;
                        const equipped = bridgeResult('equipCosmetic', 'AVATAR', av.id);
                        renderHeaderAvatar(equipped);
                        curEquipped = av.id;
                        showGameToast('success', 'Avatar Terpasang!', `Ikon profil ${av.name} berhasil digunakan.`);
                        refreshSnapshot();
                        openAvatarPickerModal('avatar', av.id);
                    } catch(e) {
                        showGameToast('info', 'Gagal Memasang Avatar', e.message);
                    } finally { card.disabled = false; }
                };

                grid.appendChild(card);
            });
            content.appendChild(grid);
            if (changedAvatarId === curEquipped) {
                const activeAvatar = grid.querySelector(`[data-avatar-id="${CSS.escape(changedAvatarId)}"]`);
                activeAvatar?.focus({ preventScroll: true });
                playUiAccent(activeAvatar);
            }
        } else {
            const grid = document.createElement('div');
            grid.style.cssText = 'display:grid; grid-template-columns:repeat(2, 1fr); gap:10px; margin-top:6px;';

            const frames = [
                { id: 'FRAME-001', name: 'Baja Klasik', icon: '🛡️', rarity: 'Umum' },
                { id: 'FRAME-002', name: 'Perunggu Juara', icon: '🥉', rarity: 'Tidak Umum' },
                { id: 'FRAME-003', name: 'Emas Taipan', icon: '🥇', rarity: 'Langka' },
                { id: 'FRAME-004', name: 'Naga Kaisar', icon: '🐉', rarity: 'Legendaris' }
            ];

            let curFrame = 'FRAME-001';
            try {
                if (bridge.getPlayerProfile) {
                    const prof = JSON.parse(bridge.getPlayerProfile());
                    if (prof.equippedFrame) curFrame = prof.equippedFrame;
                }
            } catch(e) {}

            frames.forEach(fr => {
                const isCur = fr.id === curFrame;
                const card = document.createElement('button');
                card.type = 'button';
                card.className = 'card avatar-select-btn';
                card.setAttribute('aria-label', `Pasang bingkai ${fr.name}${isCur ? ' (Sudah Terpasang)' : ''}`);
                card.setAttribute('aria-pressed', String(isCur));
                card.style.cssText = `background:var(--surface-raised); border:2px solid ${isCur ? 'var(--gold)' : 'var(--border)'}; border-radius:12px; padding:12px 8px; text-align:center; cursor:pointer; display:flex; flex-direction:column; align-items:center; gap:6px; transition:all 0.15s ease; width:100%; box-sizing:border-box; color:inherit; font:inherit;`;

                const iconDiv = document.createElement('div');
                iconDiv.style.cssText = 'font-size:2rem; margin-bottom:2px;';
                iconDiv.textContent = fr.icon;

                const name = document.createElement('strong');
                name.style.cssText = 'font-size:0.82rem; color:var(--text);';
                name.textContent = fr.name;

                const sub = document.createElement('small');
                sub.style.cssText = 'font-size:0.7rem; color:var(--text-secondary);';
                sub.textContent = fr.rarity;

                const badge = document.createElement('span');
                badge.className = 'm-tag ' + (isCur ? 'pos' : 'neutral');
                badge.style.fontSize = '0.62rem';
                badge.textContent = isCur ? '✓ Terpasang' : 'Pasang';

                card.append(iconDiv, name, sub, badge);

                card.onclick = async () => {
                    card.disabled = true;
                    try {
                        if (clockSyncRunning) await clockSyncPromise;
                        if (!card.isConnected) return;
                        bridgeResult('equipCosmetic', 'FRAME', fr.id);
                        curFrame = fr.id;
                        showGameToast('success', 'Bingkai Terpasang!', `Bingkai ${fr.name} berhasil digunakan.`);
                        refreshSnapshot();
                        openAvatarPickerModal('frame');
                    } catch(e) {
                        showGameToast('info', 'Gagal Memasang Bingkai', e.message);
                    } finally { card.disabled = false; }
                };

                grid.appendChild(card);
            });
            content.appendChild(grid);
        }
    }

    function openPlayerProfileModal(activeSubtab = 'KINERJA') {
        if (deferViewRead(openPlayerProfileModal, activeSubtab)) return;
        if (!['KINERJA', 'KEUANGAN', 'PENCAPAIAN', 'PENGATURAN'].includes(activeSubtab)) activeSubtab = 'KINERJA';
        const panel = showFlow('Profil Saya');
        playUiEntrance(panel, 180, 0);
        flowText(panel, 'Identitas & Rekam Jejak', 'Statistik lengkap performa, portofolio finansial, dan pencapaian karier Anda.');

        if (!bridge.getPlayerProfile) {
            flowText(panel, 'Status', 'Bridge profil belum tersedia.');
            return;
        }

        try {
            const p = JSON.parse(bridge.getPlayerProfile());
            renderHeaderAvatar(p);
            const fin = p.financialSummary || {};

            // Header Ringkasan Singkat di Atas
            const headerHero = document.createElement('section');
            headerHero.className = 'card wealth-hero';
            headerHero.style.cssText = 'background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:16px; margin-bottom:12px;';

            const avRow = document.createElement('div');
            avRow.style.cssText = 'display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:12px;';
            const leftCol = document.createElement('div');
            leftCol.style.cssText = 'display:flex; align-items:center; gap:12px; min-width:0; flex:1 1 auto;';
            const avImg = document.createElement('img');
            avImg.src = profileAvatarPath(p);
            avImg.onerror = () => { avImg.src = 'img/avatars/avatar_001.webp'; };
            avImg.style.cssText = 'width:54px; height:54px; border-radius:50%; object-fit:cover; border:2px solid var(--gold); background:var(--surface-raised); flex-shrink:0;';
            const textCol = document.createElement('div');
            textCol.style.cssText = 'min-width:0; flex:1;';
            const nameEl = document.createElement('strong');
            nameEl.style.cssText = 'font-size:1.05rem; color:var(--text-primary); display:block; overflow-wrap:break-word; word-break:normal;';
            nameEl.textContent = p.playerName || 'Trader Nusantara';
            const roleEl = document.createElement('small');
            roleEl.style.cssText = 'color:var(--text-secondary); display:block; overflow-wrap:break-word;';
            roleEl.textContent = `${p.careerRank || 'Novice Trader'} · Level ${p.currentLevel || 1}`;
            textCol.append(nameEl, roleEl);
            leftCol.append(avImg, textCol);
            avRow.append(leftCol);
            const avBtn = node('button', 'btn-secondary', '🎨 Ganti Avatar');
            avBtn.type = 'button';
            avBtn.style.cssText = 'padding:6px 12px; font-size:0.75rem; font-weight:700; border-radius:8px; flex-shrink:0;';
            avBtn.onclick = () => openAvatarPickerModal();
            avRow.append(avBtn);

            headerHero.append(node('span', 'eyebrow', 'TOTAL KEKAYAAN BERSIH'), node('div', 'metric-hero', fin.personalNetWorth || p.netWorth || 'Belum tersedia'), avRow);
            panel.append(headerHero);

            // 4 Sub-Tabs Navigasi: Kinerja / Keuangan / Pencapaian / Pengaturan & Tema
            const navWrap = document.createElement('div');
            navWrap.className = 'profile-subtabs-nav';
            const subtabs = [
                { id: 'KINERJA', label: 'Kinerja' },
                { id: 'KEUANGAN', label: 'Keuangan' },
                { id: 'PENCAPAIAN', label: 'Pencapaian' },
                { id: 'PENGATURAN', label: 'Pengaturan & Tema' }
            ];
            subtabs.forEach(tab => {
                const btn = document.createElement('button');
                btn.className = 'subtab-pill' + (activeSubtab === tab.id ? ' active' : '');
                btn.setAttribute('aria-pressed', String(activeSubtab === tab.id));
                btn.textContent = tab.label;
                btn.type = 'button';
                btn.onclick = () => openPlayerProfileModal(tab.id);
                navWrap.appendChild(btn);
            });
            panel.append(navWrap);

            const contentBox = document.createElement('div');
            panel.append(contentBox);

            if (activeSubtab === 'KINERJA') {
                const tradeCard = document.createElement('section');
                tradeCard.className = 'card';
                tradeCard.innerHTML = `<h2 class="card-title">Statistik Trading & Return</h2>`;
                flowText(tradeCard, 'Total order terealisasi', p.totalTrades == null ? null : `${p.totalTrades} transaksi`);
                flowText(tradeCard, 'Transaksi untung / rugi', p.profitableTrades == null || p.lossTrades == null ? null : `${p.profitableTrades} untung · ${p.lossTrades} rugi`);
                flowText(tradeCard, 'Rasio menang (Win Rate)', p.winRate || 'Belum Ada Data');
                flowText(tradeCard, 'Transaksi terbaik', p.bestTradePnL);
                flowText(tradeCard, 'Transaksi terburuk', p.worstTradePnL);

                const weeklyRet = p.performance && p.performance.weekly && p.performance.weekly.returnAvailable ? `${p.performance.weekly.returnPercent >= 0 ? '+' : ''}${Number(p.performance.weekly.returnPercent).toFixed(1)}%` : 'Belum tersedia';
                flowText(tradeCard, 'ROI mingguan', weeklyRet);
                flowButton(tradeCard, 'Lihat Laporan Kinerja Lengkap', openPerformanceReport);
                contentBox.append(tradeCard);

            } else if (activeSubtab === 'KEUANGAN') {
                const finCard = document.createElement('section');
                finCard.className = 'card';
                finCard.innerHTML = `<h2 class="card-title">Portofolio & Struktur Aset/Utang</h2>`;
                flowText(finCard, 'Kas pribadi IDR', fin.personalCashIdr);
                flowText(finCard, 'Kas pribadi USD', fin.personalCashUsd);
                flowText(finCard, 'Portofolio saham (IDR)', fin.securitiesValueIdr);
                flowText(finCard, 'Koleksi aset mewah (IDR)', fin.collectionsValueIdr);
                flowText(finCard, 'Reksa dana NAB (IDR)', fin.mutualFundsValueIdr);
                flowText(finCard, 'Kewajiban utang margin', fin.liabilitiesIdr);
                flowText(finCard, 'Dana kelolaan klien (AUM)', fin.clientAumIdr == null ? null : `${fin.clientAumIdr} (terpisah dari uang pribadi)`);
                flowButton(finCard, 'Rincian Kekayaan Bersih Konsolidasi', openConsolidatedWealthModal);
                contentBox.append(finCard);

            } else if (activeSubtab === 'PENCAPAIAN') {
                const achCard = document.createElement('section');
                achCard.className = 'card';
                achCard.innerHTML = `<h2 class="card-title">Pencapaian & Peringkat Liga</h2>`;
                flowText(achCard, 'Puncak kekayaan tertinggi', p.lifetimePeakNetWorth || p.netWorth);
                flowText(achCard, 'Hari perjalanan era aktif', p.runDaysPlayed == null ? null : `${p.runDaysPlayed} hari`);
                flowText(achCard, 'Total hari bermain', p.lifetimeDaysPlayed == null ? null : `${p.lifetimeDaysPlayed} hari`);
                flowText(achCard, 'Peringkat liga saat ini', p.playerLeagueRank == null ? 'Belum tersedia' : `#${p.playerLeagueRank}`);
                flowButton(achCard, 'Lihat Peringkat & Rival', openLeagueAndRivalModal);
                flowButton(achCard, 'Buka Penghargaan & Medali', openAchievementsModal);
                flowButton(achCard, 'Kustomisasi Avatar & Bingkai Profil', openAvatarCustomizerModal);
                contentBox.append(achCard);

            } else if (activeSubtab === 'PENGATURAN') {
                const themeCard = node('section', 'card');
                themeCard.append(node('h2', 'card-title', 'Tema'));
                const currentTheme = p.preferences?.theme || 'STOCKBIT_DARK';
                const themeGrid = node('div');
                themeGrid.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px';
                for (const [themeKey, label] of Object.entries(playerThemes)) {
                    const button = node('button', 'btn-secondary theme-choice', label);
                    button.type = 'button';
                    button.setAttribute('aria-pressed', String(currentTheme === themeKey));
                    button.onclick = () => {
                        try {
                            persistPlayerPreferences({ theme: themeKey });
                            themeGrid.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
                            button.setAttribute('aria-pressed', 'true');
                        } catch (err) {
                            showGameToast('warning', 'Gagal Mengubah Tema', err.message);
                        }
                    };
                    themeGrid.append(button);
                }
                themeCard.append(themeGrid);
                contentBox.append(themeCard);

                const prefCard = document.createElement('section');
                prefCard.className = 'card';
                prefCard.style.marginTop = '10px';
                prefCard.innerHTML = `<h2 class="card-title">Identitas & Aksesibilitas</h2>`;

                const nameLabel = document.createElement('label');
                nameLabel.textContent = 'Nama trader';
                const nameInput = document.createElement('input');
                nameInput.id = 'player-name'; nameLabel.htmlFor = nameInput.id;
                nameInput.className = 'input-field';
                nameInput.value = p.playerName || '';

                const highContrastLabel = node('label', 'check-row');
                const highContrast = node('input'); highContrast.type = 'checkbox';
                highContrast.checked = Boolean(p.preferences && p.preferences.highContrast);
                highContrastLabel.append(highContrast, node('span', '', 'Kontras tinggi (WCAG AA)'));

                const reducedMotionLabel = node('label', 'check-row');
                const reducedMotion = node('input'); reducedMotion.type = 'checkbox';
                reducedMotion.checked = Boolean(p.preferences && p.preferences.reducedMotion);
                reducedMotionLabel.append(reducedMotion, node('span', '', 'Kurangi gerakan animasi'));

                const isPowerSave = document.documentElement.classList.contains('power-save');
                const powerSaveLabel = node('label', 'check-row');
                const powerSaveCheck = node('input'); powerSaveCheck.type = 'checkbox';
                powerSaveCheck.checked = isPowerSave;
                powerSaveCheck.onchange = () => {
                    const next = powerSaveCheck.checked;
                    document.documentElement.classList.toggle('power-save', next);
                    if (next) stopUiMotion();
                    try { localStorage.setItem('game_power_save', next ? 'true' : 'false'); } catch(e) {}
                };
                powerSaveLabel.append(powerSaveCheck, node('span', '', 'Mode hemat daya / kinerja cepat'));

                const fontNotice = node('p', 'notice', 'Ukuran teks otomatis mengikuti skala teks sistem bawaan perangkat Anda.');
                const profileStatus = node('p'); profileStatus.setAttribute('role', 'status');

                // Simulasi Kemajuan Saat Offline (Adaptasi SyGame: smanger.whiletime)
                const offlineProgressLabel = node('label', 'check-row');
                const offlineProgressCheck = node('input'); offlineProgressCheck.type = 'checkbox';
                offlineProgressCheck.checked = Boolean(p.preferences ? p.preferences.offlineProgressEnabled !== false : true);
                offlineProgressLabel.append(offlineProgressCheck, node('span', '', 'Tampilkan rekap laporan saat kembali (Offline Summary)'));
                const offlineNotice = node('p', 'notice', 'Waktu pasar tetap berjalan 48× otomatis. Jika dicentang, dialog ringkasan hasil bursa & usaha akan ditampilkan saat game dibuka kembali.');

                const saveBtn = document.createElement('button');
                saveBtn.className = 'btn-primary';
                saveBtn.style.marginTop = '12px';
                saveBtn.textContent = 'Simpan Identitas & Preferensi';

                saveBtn.onclick = () => {
                    try {
                        const curPrefs = p.preferences || {};
                        const req = {
                            playerName: nameInput.value.trim(),
                            preferences: Object.assign({}, curPrefs, {
                                highContrast: highContrast.checked,
                                reducedMotion: reducedMotion.checked,
                                offlineProgressEnabled: offlineProgressCheck.checked
                            })
                        };
                        const res = bridgeResult('updatePlayerProfile', JSON.stringify(req));
                        applyPlayerPreferences(res.preferences || req.preferences);
                        profileStatus.textContent = 'Identitas dan preferensi tersimpan.';
                        refreshSnapshot();
                    } catch (err) {
                        profileStatus.textContent = 'Gagal menyimpan: ' + err.message;
                    }
                };

                prefCard.append(nameLabel, nameInput, highContrastLabel, reducedMotionLabel, powerSaveLabel, offlineProgressLabel, offlineNotice, fontNotice, saveBtn, profileStatus);
                contentBox.append(prefCard);

                // Kontrol Penyimpanan & Checkpoint
                const saveCard = document.createElement('section');
                saveCard.className = 'card';
                saveCard.style.marginTop = '10px';
                saveCard.innerHTML = `<h2 class="card-title">Penyimpanan & Progres Game</h2>`;
                flowButton(saveCard, 'Simpan progres permainan', () => {
                    try {
                        const result = JSON.parse(bridge.saveGame());
                        if (result.success) document.getElementById('native-save-warning')?.remove();
                        showGameToast(result.success ? 'success' : 'warning', result.success ? 'Penyimpanan Berhasil' : 'Save Belum Berhasil', result.message || 'Progres permainan tersimpan di penyimpanan internal perangkat.');
                    } catch (error) { showGameToast('warning', 'Save Gagal', error.message); }
                });
                flowButton(saveCard, 'Muat checkpoint tersimpan', () => {
                    if (!window.confirm('Muat checkpoint terakhir? Perubahan sejak save akan diganti. Berkas asli tidak dihapus.')) return;
                    try {
                        const result = JSON.parse(bridge.loadGame());
                        refreshSnapshot();
                        showGameToast(result.success ? 'success' : 'warning', result.success ? 'Checkpoint Dimuat' : 'Gagal Memuat', result.message || 'Hasil dari domain.');
                    } catch (error) { showGameToast('warning', 'Load Gagal', error.message); }
                });
                flowButton(saveCard, 'Panduan Bermain & Bantuan', openTutorialModal);
                flowButton(saveCard, 'Menu awal & mulai baru', openEntryPicker);
                contentBox.append(saveCard);
            }

        } catch (e) {
            flowText(panel, 'Gagal memuat profil', e.message);
        }
    }

    function openInvestorArchetypeModal() {
        if (deferViewRead(openInvestorArchetypeModal, ...arguments)) return;
        const panel = showFlow('Tipe & Gaya Trading');
        if (!bridge.getInvestorArchetype) {
            flowText(panel, 'Status', 'Layanan analisis gaya trading belum tersedia.');
            return;
        }

        try {
            const a = JSON.parse(bridge.getInvestorArchetype());

            // 1. Hero Card: Profil & Progres
            const hero = node('section', 'card');
            hero.style.cssText = 'background:linear-gradient(135deg, rgba(153,69,255,0.15) 0%, rgba(21,31,58,0.85) 100%); border:1px solid rgba(153,69,255,0.4); border-radius:12px; padding:16px; margin-bottom:14px;';
            hero.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:6px;">
                    <span class="eyebrow" style="color:#C4A1FF; font-weight:700; white-space:nowrap;">TIPE TRADING ANDA</span>
                    <span class="m-tag pos">${a.confidence || 'Dianalisis'}</span>
                </div>
                <h2 style="font-size:1.35rem; color:#FFF; font-weight:700; margin:2px 0 6px; overflow-wrap:break-word; word-break:normal;">${a.label || 'Sedang Terbentuk'}</h2>
                <p style="font-size:0.78rem; color:var(--text-secondary); line-height:1.45; margin-bottom:10px;">
                    ${a.description || 'Gaya investasi dianalisis cerdas dari riwayat transaksi pasar riil Anda.'}
                </p>
                <div style="background:rgba(0,0,0,0.3); border-radius:8px; padding:8px 12px; font-size:0.75rem; color:var(--gold);">
                    📊 <b>Progres Analisis:</b> ${a.progressText || '0/5 transaksi · 2/7 hari bursa'}
                </div>
            `;
            panel.append(hero);

            // 2. 4 Arketipe Trader di Game
            const archetypesCard = node('section', 'card');
            archetypesCard.innerHTML = `<span class="eyebrow">4 TIPE INVESTOR DI PASAR</span><h3 style="font-size:0.95rem; color:var(--text); margin:4px 0 10px;">Pilihan Karakteristik Trading</h3>`;
            const archGrid = node('div');
            archGrid.style.cssText = 'display:grid; grid-template-columns:1fr 1fr; gap:8px;';
            const archs = [
                { icon: '⚡', title: 'Day Trader', desc: 'Cuan cepat dari fluktuasi harian dan momentum tick bursa.' },
                { icon: '💎', title: 'Value Hunter', desc: 'Beli saham diskon murah di bawah nilai wajar fundamental.' },
                { icon: '👑', title: 'Whale Taipan', desc: 'Borong saham dalam jumlah masif hingga supply squeeze.' },
                { icon: '💰', title: 'Dividen Sejati', desc: 'Koleksi saham mapan untuk panen dividen tunai berkala.' }
            ];
            archs.forEach(ar => {
                const b = node('div');
                b.style.cssText = 'background:var(--surface-raised); border-radius:10px; padding:10px; border:1px solid var(--border);';
                b.innerHTML = `<div style="font-size:1.2rem; margin-bottom:4px;">${ar.icon}</div><strong style="display:block; font-size:0.82rem; color:var(--text);">${ar.title}</strong><small style="display:block; font-size:0.68rem; color:var(--text-secondary); margin-top:2px; line-height:1.3;">${ar.desc}</small>`;
                archGrid.append(b);
            });
            archetypesCard.append(archGrid);
            panel.append(archetypesCard);

            // 3. Indikator Perilaku yang Diamati
            const indCard = node('section', 'card');
            indCard.innerHTML = `<span class="eyebrow">INDIKATOR YANG DIPANTAU</span>`;
            const inds = a.observedIndicators || ['Durasi holding saham', 'Frekuensi trading harian', 'Reaksi terhadap sentimen berita', 'Toleransi risiko drawdown'];
            const indList = node('div');
            indList.style.cssText = 'display:flex; flex-wrap:wrap; gap:6px; margin-top:8px;';
            inds.forEach(ind => {
                const pill = node('span', 'm-tag neutral', ind);
                pill.style.cssText = 'font-size:0.7rem; padding:4px 10px;';
                indList.append(pill);
            });
            indCard.append(indList);
            panel.append(indCard);
        } catch (e) {
            flowText(panel, 'Gagal memuat gaya investor', e.message);
        }
    }

    function openCollectionsGalleryModal(initialCategory = 'ALL', initialOwnership = 'ALL') {
        if (deferViewRead(openCollectionsGalleryModal, ...arguments)) return;
        collectionFilterCategory = (typeof initialCategory === 'string') ? initialCategory : 'ALL';
        collectionFilterOwnership = (typeof initialOwnership === 'string') ? initialOwnership : 'ALL';
        const panel = showFlow('Galeri Koleksi Mewah');
        flowText(panel, 'Koleksi Aset Mewah', 'Koleksi kendaraan, properti, permata, seni & jam tangan mewah memberi peningkatan reputasi dan diversifikasi aset.');
        const gallery = document.createElement('div');
        panel.append(gallery);
        renderCollectionsGallery(gallery, true);
    }

    function openCollectionItemDetailModal(item) {
        if (deferViewRead(openCollectionItemDetailModal, ...arguments)) return;
        checkAndRecoverPendingCollectionIntent(item);
        const panel = showFlow('Detail Koleksi: ' + item.name);
        panel.setAttribute('data-collection-detail-id', item.id);

        const categoryLabels = {
            VEHICLE: 'Kendaraan mewah', REAL_ESTATE: 'Properti & vila',
            JEWELRY: 'Perhiasan & berlian', ART_AND_WATCHES: 'Seni & jam tangan',
            MOTOR: 'Motor & kendaraan roda dua', MOBIL: 'Mobil kolektor',
            RUMAH: 'Hunian & properti', KOMERSIAL: 'Properti komersial & lahan',
            JAM: 'Jam tangan', PERMATA: 'Perhiasan & batu mulia', SENI: 'Karya seni',
            ANTIK: 'Barang antik', KAPAL: 'Yacht & kapal', PESAWAT: 'Jet & helikopter',
            TEKNO: 'Teknologi & aset digital', MEMO: 'Memorabilia'
        };
        const rarityLabels = {
            'STANDARD': 'Umum', 'UMUM': 'Umum', 'TIDAK_UMUM': 'Tidak Umum',
            'RARE': 'Langka', 'LANGKA': 'Langka', 'EPIK': 'Epik',
            'LEGENDARY': 'Legendaris', 'LEGENDARIS': 'Legendaris'
        };

        const isOwned = Boolean(item.isOwned || item.owned);
        const isPledged = Boolean(item.isPledged || item.pledgedLoanId);
        const personalCash = latestSnapshot?.personalAccount?.cash?.IDR?.available
            ? (parseInt(String(latestSnapshot.personalAccount.cash.IDR.available).replace(/[^0-9]/g, ''), 10) || 0)
            : 0;
        const valuationPrice = Number(item.currentValuation != null ? item.currentValuation : (item.basePrice || 0));
        const canAfford = personalCash >= valuationPrice;

        const catIndo = categoryLabels[(item.category || '').toUpperCase()] || item.category || 'Aset Mewah';
        const rarityIndo = rarityLabels[(item.rarity || '').toUpperCase()] || item.rarityLabel || item.rarity || 'Standar';

        const card = node('section', 'card');
        const meta = node('div', 'section-heading');
        meta.append(node('span', 'eyebrow', `${catIndo} · ${rarityIndo}`));
        if (isOwned && isPledged) meta.append(node('span', 'badge-pledged', 'Diagunkan'));
        else if (isOwned) meta.append(node('span', 'badge-owned', '✓ Dimiliki'));
        else if (canAfford) meta.append(node('span', 'badge-available', '○ Dapat Dibeli'));
        else meta.append(node('span', 'badge-locked', '🔒 Kas Kurang'));

        const detailImgWrap = node('div', 'collection-visual-frame');
        detailImgWrap.style.background = 'radial-gradient(circle at center, #1e2d42 0%, #0d1522 100%)';
        detailImgWrap.style.borderRadius = '12px';
        detailImgWrap.style.overflow = 'hidden';
        detailImgWrap.style.display = 'flex';
        detailImgWrap.style.alignItems = 'center';
        detailImgWrap.style.justifyContent = 'center';
        detailImgWrap.style.minHeight = '180px';
        detailImgWrap.style.margin = '10px 0';

        const dImg = document.createElement('img');
        dImg.src = `images/collections/${item.id}.webp`;
        dImg.alt = item.name;
        dImg.style.maxWidth = '100%';
        dImg.style.maxHeight = '180px';
        dImg.style.objectFit = 'contain';
        dImg.onerror = () => { dImg.src = `images/collections/${item.id}.png`; };
        detailImgWrap.appendChild(dImg);

        card.append(meta, detailImgWrap, node('h2', 'card-title', item.name));

        flowText(card, 'Status kepemilikan', isOwned ? (isPledged ? '✓ Dimiliki (Diagunkan pada pinjaman)' : '✓ Dimiliki Pemain') : (canAfford ? '○ Tersedia di Galeri' : '🔒 Belum Terbeli (Kas tidak cukup)'));
        flowText(card, 'Valuasi terkini', formatMoney(item.currentValuation));
        flowText(card, 'Harga beli dasar', formatMoney(item.basePrice));
        flowText(card, 'Biaya pemeliharaan harian', item.dailyMaintenanceCost == null ? '-' : `${formatMoney(item.dailyMaintenanceCost)} / hari`);
        flowText(card, 'Bonus reputasi karier', item.reputationBonus == null ? '-' : `+${item.reputationBonus} poin reputasi`);
        flowText(card, 'Status agunan pinjaman', isPledged ? `Diagunkan pada pinjaman ${item.pledgedLoanId} (tidak dapat dijual)` : 'Bebas agunan (dapat dijual sewaktu-waktu)');
        if (item.maintenanceArrears && Number(item.maintenanceArrears) > 0) {
            flowText(card, 'Tunggakan pemeliharaan', formatMoney(item.maintenanceArrears));
        }
        flowText(card, 'Kas pribadi tersedia', formatMoney(personalCash));
        panel.append(card);

        const actions = node('section', 'card');
        actions.append(node('h3', 'card-title', 'Tindakan Transaksi'));
        if (!isOwned) {
            if (canAfford) {
                flowButton(actions, `Konfirmasi Beli Koleksi (${formatMoney(valuationPrice)})`, () => {
                    let reqId = null;
                    try {
                        let actualPrice = valuationPrice;
                        if (bridge.getCollections) {
                            try {
                                const freshRes = JSON.parse(bridge.getCollections());
                                const list = Array.isArray(freshRes) ? freshRes : (freshRes.collections || freshRes.items || []);
                                const fresh = list.find(x => x.id === item.id);
                                if (fresh) {
                                    const freshPrice = Number(fresh.currentValuation != null ? fresh.currentValuation : (fresh.basePrice || 0));
                                    if (freshPrice !== actualPrice) {
                                        clearCollectionIntent(item.id, true);
                                        showGameToast('info', 'Valuasi Koleksi Berubah', `Harga saat ini telah diperbarui menjadi ${formatMoney(freshPrice)}. Tinjau kembali sebelum konfirmasi.`);
                                        openCollectionItemDetailModal(fresh);
                                        return;
                                    }
                                    actualPrice = freshPrice;
                                }
                            } catch(e) {}
                        }
                        reqId = getOrCreateCollectionRequestId(item.id, true, actualPrice);
                        const res = JSON.parse(bridge.transactCollection(JSON.stringify({requestId: reqId, itemId: item.id, buy: true, expectedPrice: actualPrice})));
                        if (!res.success) {
                            if (res.status === 'STALE_VALUATION') {
                                clearCollectionIntent(item.id, true);
                                showGameToast('info', 'Valuasi Koleksi Berubah', res.message || 'Harga telah diperbarui. Tinjau kembali sebelum konfirmasi.');
                                if (bridge.getCollections) {
                                    try {
                                        const freshRes = JSON.parse(bridge.getCollections());
                                        const list = Array.isArray(freshRes) ? freshRes : (freshRes.collections || freshRes.items || []);
                                        const fresh = list.find(x => x.id === item.id);
                                        if (fresh) { openCollectionItemDetailModal(fresh); return; }
                                    } catch(e) {}
                                }
                                refreshSnapshot();
                                return;
                            }
                            if (/kas.*tidak mencukupi|bukan milik|diagunkan/i.test(res.message || '')) {
                                clearCollectionIntent(item.id, true);
                            }
                            throw new Error(res.message);
                        }
                        clearCollectionIntent(item.id, true);
                        const transAmount = res.amount ? formatMoney(res.amount) : formatMoney(actualPrice);
                        showGameToast('success', 'Koleksi Berhasil Dibeli!', `${item.name} berhasil dibeli seharga ${transAmount}. Masuk ke galeri aset mewah.`);
                        refreshSnapshot();
                        closeFlow();
                        loadFirmaView('koleksi');
                        if (currentTab === 'firma') playUiAccent(views.firma.querySelector(`[data-collection-id="${CSS.escape(String(item.id))}"]`));
                    } catch(err) {
                        showGameToast('info', 'Pembelian Gagal', err.message);
                    }
                });
            } else {
                actions.append(node('p', 'notice', `Kas pribadi Anda (${formatMoney(personalCash)}) belum mencukupi untuk membeli ${item.name} pada valuasi terkini (${formatMoney(valuationPrice)}). Tambah saldo kas dari hasil trading atau dividen usaha.`));
            }
        } else {
            if (isPledged) {
                actions.append(node('p', 'notice', `Barang koleksi ini sedang dijadikan agunan untuk pinjaman ${item.pledgedLoanId}. Lunasi pinjaman terlebih dahulu untuk melepaskan hak jual.`));
            } else {
                flowButton(actions, `Konfirmasi Jual Koleksi (Terima ${formatMoney(item.currentValuation)})`, () => {
                    let reqId = null;
                    try {
                        let actualPrice = Number(item.currentValuation != null ? item.currentValuation : (item.basePrice || 0));
                        if (bridge.getCollections) {
                            try {
                                const freshRes = JSON.parse(bridge.getCollections());
                                const list = Array.isArray(freshRes) ? freshRes : (freshRes.collections || freshRes.items || []);
                                const fresh = list.find(x => x.id === item.id);
                                if (fresh) {
                                    const freshPrice = Number(fresh.currentValuation != null ? fresh.currentValuation : (fresh.basePrice || 0));
                                    if (freshPrice !== actualPrice) {
                                        clearCollectionIntent(item.id, false);
                                        showGameToast('info', 'Valuasi Koleksi Berubah', `Harga jual saat ini telah diperbarui menjadi ${formatMoney(freshPrice)}. Tinjau kembali sebelum konfirmasi.`);
                                        openCollectionItemDetailModal(fresh);
                                        return;
                                    }
                                    actualPrice = freshPrice;
                                }
                            } catch(e) {}
                        }
                        reqId = getOrCreateCollectionRequestId(item.id, false, actualPrice);
                        const res = JSON.parse(bridge.transactCollection(JSON.stringify({requestId: reqId, itemId: item.id, buy: false, expectedPrice: actualPrice})));
                        if (!res.success) {
                            if (res.status === 'STALE_VALUATION') {
                                clearCollectionIntent(item.id, false);
                                showGameToast('info', 'Valuasi Koleksi Berubah', res.message || 'Harga telah diperbarui. Tinjau kembali sebelum konfirmasi.');
                                if (bridge.getCollections) {
                                    try {
                                        const freshRes = JSON.parse(bridge.getCollections());
                                        const list = Array.isArray(freshRes) ? freshRes : (freshRes.collections || freshRes.items || []);
                                        const fresh = list.find(x => x.id === item.id);
                                        if (fresh) { openCollectionItemDetailModal(fresh); return; }
                                    } catch(e) {}
                                }
                                refreshSnapshot();
                                return;
                            }
                            if (/bukan milik|diagunkan/i.test(res.message || '')) {
                                clearCollectionIntent(item.id, false);
                            }
                            throw new Error(res.message);
                        }
                        clearCollectionIntent(item.id, false);
                        const transAmount = res.amount ? formatMoney(res.amount) : formatMoney(actualPrice);
                        showGameToast('success', 'Koleksi Berhasil Terjual!', `${item.name} berhasil dijual seharga ${transAmount}.`);
                        refreshSnapshot();
                        closeFlow();
                        loadFirmaView('koleksi');
                    } catch(err) {
                        showGameToast('info', 'Penjualan Gagal', err.message);
                    }
                });
            }
        }
        panel.append(actions);
    }

    function updateMarginCallNotice(call) {
        const existing = document.getElementById('margin-call-notice');
        if (!(Number(call?.deadlineRealAt) > 0)) { existing?.remove(); return; }
        const message = Number(call.remainingRealMs) > 0
            ? 'Margin call · tambah jaminan atau kurangi utang. Batas 120 menit nyata sejak peringatan.'
            : 'Tenggat margin call habis · periksa status likuidasi.';
        const notice = existing || node('button', 'btn-secondary');
        notice.id = 'margin-call-notice'; notice.type = 'button';
        notice.textContent = message; notice.onclick = openRiskModal;
        if (!existing) document.getElementById('main-content').prepend(notice);
    }

    function updateMarginDeadline() {
        const countdown = document.getElementById('margin-deadline');
        if (!countdown) return;
        const remaining = Math.max(0, Number(countdown.dataset.remainingMs) - Math.max(0, performance.now() - Number(countdown.dataset.startedAt)));
        countdown.textContent = remaining > 0
            ? `${Math.ceil(remaining / 60000)} menit nyata tersisa`
            : 'Tenggat habis · periksa status likuidasi';
    }

    function openRiskModal() {
        if (deferViewRead(openRiskModal, ...arguments)) return;
        const panel = showFlow('Fasilitas margin & risiko');
        playUiEntrance(panel, 180, 0);
        const executeRisk = (method, request, section, status) => {
            const controls = [...section.querySelectorAll('button')].map(button => [button, button.disabled]);
            controls.forEach(([button]) => button.disabled = true);
            const uncertain = () => { status.textContent = 'Hasil atau penyimpanan belum terkonfirmasi. Buka kembali layar risiko dan periksa utang serta kewajiban sebelum mencoba lagi.'; };
            let result;
            try { result = JSON.parse(bridge[method](JSON.stringify(request))); }
            catch (error) { uncertain(); return; }
            if (!result.success) {
                if (/penyimpanan|serialisasi|save/i.test(result.message || '')) { uncertain(); return; }
                controls.forEach(([button, disabled]) => button.disabled = disabled);
                status.textContent = result.message || 'Tindakan ditolak domain.'; return;
            }
            refreshSnapshot(); openRiskModal();
            showGameToast('success', 'Risiko diperbarui', result.message);
        };
        if (!bridge.getRiskSnapshot) {
            flowText(panel, 'Risiko', 'Rincian risiko belum dapat dimuat.'); return;
        }
        try {
            const risk = JSON.parse(bridge.getRiskSnapshot());
            if (!risk.success) throw new Error(risk.message || 'Snapshot risiko gagal dimuat');
            flowText(panel, 'Akun', `${risk.accountName} (${risk.accountId})`);
            flowText(panel, 'Ekuitas bersih', risk.equity);
            flowText(panel, 'Status margin', risk.marginCallDeadlineRealAt > 0
                ? (risk.marginCallRemainingRealMs > 0 ? 'Margin call · tambah jaminan' : 'Tenggat habis · likuidasi mengikuti antrean pasar')
                : risk.statusLabel);
            if (risk.marginCallDeadlineRealAt > 0) {
                flowText(panel, 'Batas waktu nyata', new Date(risk.marginCallDeadlineRealAt).toLocaleString('id-ID'));
                const countdown = node('p'); countdown.id = 'margin-deadline';
                countdown.dataset.remainingMs = String(Math.max(0, Number(risk.marginCallRemainingRealMs) || 0));
                countdown.dataset.startedAt = String(performance.now());
                panel.append(countdown); updateMarginDeadline();
                flowButton(panel, 'Periksa status margin', openRiskModal);
            }
            flowText(panel, 'Rasio margin', `${risk.marginRatioPercent} (Rasio: ${risk.marginRatio})`);
            flowText(panel, 'Total eksposur portofolio', risk.totalExposure);
            flowText(panel, 'Utang margin IDR', risk.marginDebtIdr);
            flowText(panel, 'Utang margin USD', risk.marginDebtUsd);
            flowText(panel, 'Total utang tertimbang', risk.marginDebtTotal);
            flowText(panel, 'Ketentuan', 'Daya beli maksimal 3x modal; jaminan minimum 30%. Bunga 0,02% per hari game. Bunga yang tidak terbayar masuk pokok utang.');

            const loanSection = document.createElement('section');
            loanSection.className = 'card';
            const loanTitle = document.createElement('h2');
            loanTitle.className = 'card-title';
            loanTitle.textContent = 'Kelola pinjaman margin';
            loanSection.append(loanTitle);

            const curLabel = document.createElement('label'); curLabel.htmlFor = 'margin-cur-select'; curLabel.textContent = 'Mata uang pinjaman';
            const curSelect = document.createElement('select'); curSelect.id = 'margin-cur-select'; curSelect.className = 'input-field';
            ['IDR', 'USD'].forEach(c => { const opt = document.createElement('option'); opt.value = c; opt.textContent = c; curSelect.append(opt); });

            const amtLabel = document.createElement('label'); amtLabel.htmlFor = 'margin-amt-input'; amtLabel.textContent = 'Nominal pinjaman / pelunasan';
            const amtInput = document.createElement('input'); amtInput.id = 'margin-amt-input'; amtInput.type = 'number'; amtInput.min = '1'; amtInput.className = 'input-field';
            amtInput.placeholder = 'Jumlah uang';

            const errDisplay = document.createElement('p'); errDisplay.id = 'margin-error'; errDisplay.setAttribute('role', 'alert'); errDisplay.style.color = 'var(--negative)';

            const btnBorrow = document.createElement('button');
            btnBorrow.className = 'btn-primary';
            btnBorrow.textContent = 'Tarik pinjaman margin';
            applyCareerGate(btnBorrow, 'margin');
            btnBorrow.style.marginBottom = '8px';
            btnBorrow.onclick = () => {
                const val = Number(amtInput.value);
                if (!Number.isFinite(val) || val <= 0) { errDisplay.textContent = 'Isi nominal pinjaman yang positif.'; return; }
                executeRisk('takeMarginLoan', {currency: curSelect.value, amount: String(val)}, loanSection, errDisplay);
            };

            const btnRepay = document.createElement('button');
            btnRepay.className = 'btn-secondary';
            btnRepay.textContent = 'Lunasi utang margin';
            btnRepay.onclick = () => {
                const val = Number(amtInput.value);
                if (!Number.isFinite(val) || val <= 0) { errDisplay.textContent = 'Isi nominal pelunasan yang positif.'; return; }
                executeRisk('repayMarginLoan', {currency: curSelect.value, amount: String(val)}, loanSection, errDisplay);
            };

            loanSection.append(curLabel, curSelect, amtLabel, amtInput, errDisplay, btnBorrow, btnRepay);
            panel.append(loanSection);

            const shortSection = node('section', 'card');
            shortSection.append(node('h2', '', 'Pinjaman saham & short'));
            shortSection.append(node('p', '', 'Hasil penjualan ditahan sebagai jaminan. Harga beli kembali dan biaya pinjaman dapat menambah kewajiban; ketersediaan saham diperiksa saat eksekusi.'));
            (risk.shortPositions || []).forEach(position => {
                const row = node('section', 'data-row');
                row.append(node('h3', '', `${position.ticker} · ${position.exchange}`));
                flowText(row, 'Saham wajib dikembalikan', position.shares);
                flowText(row, 'Jaminan ditahan', position.collateral);
                flowText(row, 'Kewajiban pada harga saat ini', position.liability);
                flowText(row, 'Laba/rugi belum terealisasi', position.unrealizedPnl);
                flowText(row, 'Biaya pinjaman harian', position.dailyBorrowFee);
                shortSection.append(row);
            });
            if (!(risk.shortPositions || []).length) emptyState(shortSection, 'Tidak ada posisi short', 'Kewajiban dan jaminan posisi aktif akan tercatat di sini.');
            const shortInstrument = instrumentSelect(shortSection, 'Saham untuk short / beli kembali', 'short-instrument');
            const shortLabel = node('label', '', 'Jumlah saham'); shortLabel.htmlFor = 'short-shares';
            const shortShares = node('input', 'input-field'); shortShares.id = 'short-shares'; shortShares.type = 'number'; shortShares.min = '1'; shortShares.step = '1';
            const shortStatus = node('p'); shortStatus.setAttribute('role', 'status');
            shortSection.append(shortLabel, shortShares, shortStatus);
            [['Buka posisi short', 'openShortPosition'], ['Beli kembali saham short', 'closeShortPosition']].forEach(([label, method]) => {
                const button = flowButton(shortSection, label, () => {
                    const shares = Number(shortShares.value), ticker = shortInstrument.value.split(':')[1];
                    if (!ticker || !Number.isSafeInteger(shares) || shares <= 0) { shortStatus.textContent = 'Pilih saham dan isi jumlah saham bulat yang positif.'; shortShares.focus(); return; }
                    if (!window.confirm(`${label}: ${shares} saham ${ticker} pada harga domain saat eksekusi? Perubahan harga dan biaya memengaruhi kas serta jaminan.`)) return;
                    executeRisk(method, {ticker, shares}, shortSection, shortStatus);
                });
                if (method === 'openShortPosition') applyCareerGate(button, 'short');
            });
            panel.append(shortSection);

            const logSection = document.createElement('section');
            logSection.className = 'card';
            const logTitle = document.createElement('h2');
            logTitle.className = 'card-title';
            logTitle.textContent = 'Jejak audit kepatuhan & risiko';
            logSection.append(logTitle);
            if (!risk.auditLogs || !risk.auditLogs.length) {
                flowText(logSection, 'Audit', 'Belum ada catatan pelanggaran atau fasilitas.');
            } else {
                risk.auditLogs.forEach(item => {
                    const row = document.createElement('div');
                    row.style.borderBottom = '1px solid var(--divider)';
                    row.style.padding = '8px 0';
                    flowText(row, item.categoryLabel, item.description);
                    flowText(row, 'Mitigasi', item.mitigation);
                    logSection.append(row);
                });
            }
            panel.append(logSection);

        } catch (error) { flowText(panel, 'Risiko gagal dimuat', error.message); }
    }

    function openFxForm(draft = null) {
        const panel = showFlow('Konversi FX');
        if (!currentAccount || !bridge.previewFx || !bridge.confirmFx) {
            flowText(panel, 'FX belum tersedia', 'Bridge preview/konfirmasi domain belum tersedia.'); return;
        }
        flowText(panel, 'Akun', currentAccount.name || 'Akun Pribadi');
        flowText(panel, 'Aturan simulasi', 'Penukaran memakai kurs dan biaya simulasi. Periksa jumlah bersih pada langkah berikutnya.');
        const fromLabel = document.createElement('label'); fromLabel.htmlFor = 'fx-from'; fromLabel.textContent = 'Mata uang asal';
        const from = document.createElement('select'); from.id = 'fx-from'; from.className = 'input-field';
        ['IDR', 'USD'].forEach(currency => { const option = document.createElement('option'); option.value = currency; option.textContent = currency; from.append(option); });
        from.value = draft ? draft.from : 'IDR';
        const amountLabel = document.createElement('label'); amountLabel.htmlFor = 'fx-amount'; amountLabel.textContent = 'Jumlah mata uang asal';
        const amount = document.createElement('input'); amount.id = 'fx-amount'; amount.type = 'number'; amount.min = '0'; amount.step = 'any'; amount.className = 'input-field';
        amount.value = draft ? draft.amount : '';
        const error = document.createElement('p'); error.setAttribute('role', 'alert'); error.tabIndex = -1;
        panel.append(fromLabel, from, amountLabel, amount, error);
        flowButton(panel, 'Tinjau konversi', function reviewFx() {
            if (deferViewRead(reviewFx)) return;
            if (!Number.isFinite(Number(amount.value)) || Number(amount.value) <= 0) { error.textContent = 'Isi jumlah positif dalam mata uang asal.'; error.focus(); return; }
            const request = {accountId:currentAccount.id, from:from.value, to:from.value === 'IDR' ? 'USD' : 'IDR', amount:amount.value, requestId:generateSafeId('FX-UI')};
            try {
                const preview = JSON.parse(bridge.previewFx(JSON.stringify(request)));
                if (!preview.success) { error.textContent = preview.message || 'Preview FX ditolak'; error.focus(); return; }
                showFxReview(preview, request);
            } catch (failure) { error.textContent = 'Preview FX gagal: ' + failure.message; error.focus(); }
        });
    }
    function showFxReview(preview, request) {
        const panel = showFlow('Tinjau konversi FX', true);
        playUiEntrance(panel);
        panel.append(node('p', 'caption', preview.accountName));
        flowText(panel, 'Bayar', preview.amount);
        flowText(panel, 'Terima', preview.net);
        const details = node('details', 'card');
        details.append(node('summary', '', 'Rincian konversi'));
        flowText(details, 'Kurs efektif (IDR per USD)', preview.effectiveRate);
        flowText(details, 'Biaya', preview.fee);
        flowText(details, 'Estimasi saldo setelah tukar', `${preview.sourceBalanceAfter} / ${preview.targetBalanceAfter}`);
        flowText(details, 'Kuotasi berlaku hingga', new Date(preview.expiresAt).toLocaleTimeString('id-ID'));
        panel.append(details);
        flowButton(panel, 'Ubah nominal', () => openFxForm(request));
        flowButton(panel, 'Konfirmasi konversi', async event => {
            const button = event.currentTarget;
            button.disabled = true;
            request.quoteId = preview.quoteId;
            try {
                if (clockSyncRunning) await clockSyncPromise;
                const result = JSON.parse(bridge.confirmFx(JSON.stringify(request)));
                const receipt = showFlow('Hasil Konversi FX', true);
                const isSuccess = Boolean(result.success);
                const statusHuman = isSuccess ? (result.status === 'SETTLED' ? '✓ Selesai' : result.status) : 'Ditolak';
                const accountHuman = currentAccount?.name || preview.accountName || 'Akun Pribadi';

                const statusRow = flowText(receipt, 'Status', statusHuman);
                if (isSuccess && result.status === 'SETTLED') playUiAccent(statusRow);
                flowText(receipt, 'Akun', accountHuman);
                flowText(receipt, 'Pesan', result.message || (isSuccess ? 'Konversi valuta berhasil diproses.' : 'Konversi gagal.'));

                if (isSuccess) {
                    flowText(receipt, 'Konversi Bersih', `${result.amount} ${request.from} → ${result.net} ${request.to}`);
                    flowText(receipt, 'Kurs Efektif', `${result.effectiveRate} IDR / USD`);
                    flowText(receipt, 'Biaya Transaksi', result.fee || 'Rp 0');

                    const techDetails = document.createElement('details');
                    techDetails.className = 'card';
                    techDetails.style.marginTop = '10px';
                    techDetails.innerHTML = `
                        <summary style="font-size:0.8rem; font-weight:700; cursor:pointer; color:var(--text-secondary);">Rincian Bukti & Keterlacakan Transaksi</summary>
                        <div class="data-row" style="margin-top:6px;"><span>ID Permintaan</span><strong style="font-size:0.75rem; word-break:break-all;">${request.requestId}</strong></div>
                        <div class="data-row"><span>ID Kuotasi</span><strong style="font-size:0.75rem;">${result.quoteId || preview.quoteId}</strong></div>
                        <div class="data-row"><span>Akun ID</span><strong>${result.accountId || request.accountId}</strong></div>
                    `;
                    receipt.appendChild(techDetails);
                } else {
                    flowButton(receipt, 'Kembali ke Draft FX', () => openFxForm(request));
                }
                refreshSnapshot();
            } catch (failure) {
                button.disabled = false;
                console.error('FX Confirm error:', failure);
                flowText(panel, 'Status belum terkonfirmasi', `Jangan membuat permintaan baru. Pertahankan ID ${request.requestId}; pemulihan status FX masih dalam remediasi.`);
            }
        });
    }

    // 5. Order Ticket Modal Handling
    const orderModal = document.getElementById('order-modal');
    const btnCloseModal = document.getElementById('btn-close-modal');
    const inputOrderQty = document.getElementById('order-qty');
    const inputOrderLimit = document.getElementById('order-limit-price');
    const estTotalDisplay = document.getElementById('order-est-total');

    const orderTypesDialog = document.getElementById('order-types-dialog');
    document.getElementById('btn-order-types').onclick = () => orderTypesDialog.showModal();
    document.getElementById('btn-close-order-types').onclick = () => orderTypesDialog.close();
    orderTypesDialog.addEventListener('close', () => document.getElementById('btn-order-types').focus());
    for (const [id, delta] of [['order-lot-minus', -1], ['order-lot-plus', 1]]) {
        document.getElementById(id).onclick = () => {
            inputOrderQty.value = Math.max(1, Number(inputOrderQty.value) + delta);
            updateOrderEstimate();
        };
    }
    for (const [id, delta] of [['order-price-minus', -1], ['order-price-plus', 1]]) {
        document.getElementById(id).onclick = async () => {
            const instrument = selectedInstrument;
            const ticketVersion = orderTicketVersion;
            const startingPrice = inputOrderLimit.value;
            const type = selectedOrderType();
            try {
                if (clockSyncRunning) await clockSyncPromise;
                if (!instrument || ticketVersion !== orderTicketVersion || clockSyncBlocked
                        || startingPrice !== inputOrderLimit.value || type !== selectedOrderType()) return;
                const result = bridgeResult('getAdjacentOrderPrice', instrument.id,
                    startingPrice || instrument.currentPriceRaw, delta);
                inputOrderLimit.value = result.price; updateOrderEstimate();
            } catch (error) { document.getElementById('order-error').textContent = error.message; }
        };
    }
    function renderOrderTicketMarket() {
        if (!selectedInstrument) return;
        const stock = selectedInstrument, values = marketStatsValues(stock);
        const section = document.getElementById('order-market-context');
        section.replaceChildren();
        const stats = node('div', 'order-market-stats');
        for (const [label, field] of [['Open','openPriceRaw'],['Prev','previousCloseRaw'],['High','highPriceRaw'],['Low','lowPriceRaw'],['Volume','volumeLots'],['Nilai','dayValueRaw']]) {
            const row = node('div'); row.append(node('span','',label),node('strong','',values[field])); stats.append(row);
        }
        section.append(stats);
        try {
            const book = bridgeResult('getOrderBook', stock.id);
            const table = node('table', 'order-ticket-book'); table.append(node('caption', '', 'Ketuk harga bid/ask untuk mengisi harga limit'));
            const head = node('tr'); ['Lot','Bid','Ask','Lot'].forEach(text => head.append(node('th','',text))); table.append(head);
            const levels = Math.max(book.bids?.length || 0, book.asks?.length || 0);
            for (let i=0; i<Math.min(5,levels); i++) {
                const row = node('tr'), bid = book.bids[i], ask = book.asks[i];
                row.append(node('td','',bid ? (bid.quantity / stock.lotSize).toLocaleString('id-ID') : '—'));
                for (const [level, side] of [[bid,'bid'],[ask,'ask']]) {
                    const cell = node('td',side === 'bid' ? 'positive' : 'negative');
                    if (level) { const button = node('button','',Number(level.price).toLocaleString('id-ID',{maximumFractionDigits:4})); button.onclick = () => { document.querySelector('input[name="order-type"][value="LIMIT"]').checked=true; inputOrderLimit.value=level.price; updateOrderEstimate(); }; cell.append(button); }
                    else cell.textContent='—'; row.append(cell);
                }
                row.append(node('td','',ask ? (ask.quantity / stock.lotSize).toLocaleString('id-ID') : '—')); table.append(row);
            }
            const scroller = node('div', 'table-scroll');
            scroller.tabIndex = 0;
            scroller.setAttribute('role', 'region');
            scroller.setAttribute('aria-label', 'Antrean harga bid dan ask');
            scroller.append(table);
            section.append(scroller);
        } catch (error) { section.append(node('p','',error.message)); }
    }

    function selectedOrderType() {
        return document.querySelector('input[name="order-type"]:checked')?.value || 'LIMIT';
    }

    let ticketOpener = null;
    let orderTicketVersion = 0;
    async function openOrderTicket(stock, preselectedSide, limitPrice) {
        if (clockSyncRunning) {
            try { await clockSyncPromise; }
            catch (error) { showGameToast('error', 'Gagal Menyiapkan Order', error.message); return; }
        }
        leverageSelect.value = '1';
        orderTicketVersion++;
        ticketOpener = document.activeElement;
        selectedInstrument = stock;
        document.getElementById('order-unit-label').textContent = `${stock.lotSize > 1 ? "Lot" : "Unit"} (1 = ${stock.lotSize} saham)`;
        document.getElementById('order-price-label').textContent = `Harga limit (${stock.currency})`;
        inputOrderLimit.step = 'any';
        document.getElementById('modal-stock-ticker').textContent = stock.ticker + ' (' + stock.exchange + ')';
        document.getElementById('modal-stock-price').textContent = stock.currentPrice;
        if (limitPrice != null) document.querySelector('input[name="order-type"][value="LIMIT"]').checked = true;
        inputOrderLimit.value = limitPrice ?? parseCleanPrice(stock.currentPriceRaw || stock.currentPrice);
        inputOrderQty.value = 1;
        document.getElementById('order-percent').value = 0;
        document.getElementById('order-percent-label').value = '0%';
        document.getElementById('order-stock-name').textContent = stock.name || '';
        orderModal.inert = false;
        orderModal.classList.add('active');
        document.querySelectorAll('body > :not(#order-modal):not(script):not(#toast-container)').forEach(node => node.inert = true);
        const accContext = document.getElementById('order-account-context');
        accContext.innerHTML = '';
        if (latestSnapshot && latestSnapshot.tradingAccounts && latestSnapshot.tradingAccounts.length > 1) {
            const accSelect = document.createElement('select');
            accSelect.id = 'order-account-select';
            accSelect.setAttribute('aria-label', 'Akun order');
            accSelect.className = 'input-field';
            accSelect.style.marginBottom = '8px';
            latestSnapshot.tradingAccounts.forEach(a => {
                const opt = document.createElement('option');
                opt.value = a.id;
                opt.textContent = `Akun: ${a.name} (${a.type === 'CLIENT' ? 'Klien' : 'Pribadi'})`;
                if (currentAccount && currentAccount.id === a.id) opt.selected = true;
                accSelect.appendChild(opt);
            });
            const accountName = node('strong', 'order-selected-account', accSelect.selectedOptions[0]?.textContent);
            accSelect.onchange = () => {
                accountName.textContent = accSelect.selectedOptions[0]?.textContent || '';
                const chosen = latestSnapshot.tradingAccounts.find(x => x.id === accSelect.value);
                if (chosen) {
                    currentAccount = { id: chosen.id, name: chosen.name, type: chosen.type };
                    showGameToast('info', 'Akun Aktif Beralih', `Sekarang mengelola ${chosen.name} (${chosen.type === 'CLIENT' ? 'Akun Klien' : 'Akun Pribadi'}).`);
                    updateOrderEstimate();
                }
            };
            accContext.append(accountName, accSelect);
        } else {
            accContext.textContent = currentAccount ? `Akun: ${currentAccount.name}` : 'Akun belum tersedia';
        }
        document.querySelectorAll('.side-btn').forEach(button => {
            const match = preselectedSide && button.dataset.side === preselectedSide;
            button.classList.toggle('active', !!match);
            button.setAttribute('aria-pressed', String(!!match));
            button.style.background = '';
            button.style.color = '';
        });
        document.getElementById('order-error').textContent = '';
        const details = document.getElementById('order-ticket-details');
        details.open = preselectedSide !== 'SELL';
        updateOrderEstimate();
        if (details.open) renderOrderTicketMarket();
        btnCloseModal.focus();
        playUiEntrance(orderModal.querySelector('.order-ticket'), 180);
    }

    function closeOrderTicket() {
        orderTicketVersion++;
        stopUiMotion();
        orderTypesDialog.close();
        orderModal.classList.remove('active');
        document.querySelectorAll('body > :not(#order-modal):not(script)').forEach(node => {
            node.inert = Boolean(flowPanel) && !node.matches('.flow-page, #toast-container') && (flowPanel.closest('.flow-page').classList.contains('isolated') || !node.matches('.bottom-nav'));
        });
        selectedInstrument = null;
        if (ticketOpener && ticketOpener.isConnected) ticketOpener.focus();
    }

    document.addEventListener('keydown', event => {
        if (!orderModal.classList.contains('active')) return;
        if (orderTypesDialog.open) { if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); orderTypesDialog.close(); } return; }
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopImmediatePropagation();
            closeOrderTicket();
        } else if (event.key === 'Tab') {
            const controls = Array.from(orderModal.querySelectorAll('button, input, select, [tabindex]')).filter(node => !node.disabled && node.getClientRects().length);
            const first = controls[0], last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault(); last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault(); first.focus();
            }
        }
    });
    let lastBackPressTime = 0;
    window.closeActiveLayer = () => {
        const notificationDialog = document.querySelector('.notification-permission-dialog[open]');
        if (notificationDialog) { notificationDialog.close(); return true; }
        if (orderTypesDialog.open) { orderTypesDialog.close(); return true; }
        if (orderModal && orderModal.classList.contains('active')) { closeOrderTicket(); return true; }
        if (flowPanel || document.querySelector('.flow-page')) { return closeFlow(); }
        if (currentTab === 'keuangan') { returnToFinanceMenu(); return true; }
        if (currentTab !== 'beranda') {
            switchTab('beranda');
            return true;
        }
        const now = Date.now();
        if (now - lastBackPressTime < 2500) {
            return false; // Izinkan Activity Android memanggil finish()
        }
        lastBackPressTime = now;
        showGameToast('info', 'Keluar Game', 'Tekan sekali lagi untuk keluar dari Game Saham.');
        return true;
    };
    window.showGameToast = showGameToast;

    btnCloseModal.addEventListener('click', closeOrderTicket);

    const leverageSelect = node('select', 'input-field');
    const leverageLabel = node('label', '', 'Pendanaan');
    leverageLabel.className = 'order-field-row';
    leverageLabel.append(leverageSelect);
    estTotalDisplay.before(leverageLabel);
    leverageSelect.addEventListener('change', updateOrderEstimate);

    let orderEstimateWaiting = false;
    document.getElementById('order-ticket-details').addEventListener('toggle', event => {
        if (event.currentTarget.open && orderModal.classList.contains('active')) renderOrderTicketMarket();
    });
    function updateOrderEstimate() {
        if (!selectedInstrument) {
            estTotalDisplay.textContent = 'Biaya dan perkiraan kas akan ditampilkan sebelum order dikirim.';
            return;
        }
        const type = selectedOrderType();
        document.getElementById('btn-order-types').textContent = ({LIMIT:'Limit',MARKET:'Market',STOP_LOSS:'Batas rugi',TAKE_PROFIT:'Target untung'}[type] || type) + ' ▾';
        document.getElementById('order-price-row').hidden = type === 'MARKET';
        document.getElementById('order-expiry-label').textContent = type === 'MARKET' ? 'Langsung' : 'Sampai dibatalkan';
        inputOrderLimit.disabled = type === 'MARKET';
        inputOrderLimit.hidden = type === 'MARKET';
        document.getElementById('order-price-label').hidden = type === 'MARKET';
        const side = document.querySelector('.side-btn.active')?.dataset.side;
        document.getElementById('order-ticket-title').textContent = side === 'SELL' ? 'Jual saham' : 'Beli saham';
        orderModal.classList.toggle('is-sell', side === 'SELL');
        const maxLeverage = side === 'BUY' && type === 'MARKET' && currentAccount?.id === latestSnapshot?.personalAccount?.id
            ? Math.min(3, Number(selectedInstrument.maxLeverage) || 1) : 1;
        if (leverageSelect.dataset.limit !== String(maxLeverage)) {
            leverageSelect.dataset.limit = String(maxLeverage);
            leverageSelect.replaceChildren();
            for (let value = 1; value <= maxLeverage; value++) {
                const option = node('option', '', value === 1 ? 'Tunai' : `${value}x leverage`);
                option.value = value;
                leverageSelect.append(option);
            }
        }
        leverageLabel.hidden = maxLeverage < 2;
        const sellTypes = {
            LIMIT: ['Harga minimum', 'Jual di harga ini atau lebih tinggi.'],
            MARKET: ['', 'Terisi penuh di harga yang tersedia atau batal.'],
            STOP_LOSS: ['Pemicu batas rugi', 'Order aktif saat harga turun ke pemicu atau lebih rendah.'],
            TAKE_PROFIT: ['Pemicu target untung', 'Order aktif saat harga naik ke pemicu atau lebih tinggi.']
        };
        const modeHint = document.getElementById('order-mode-hint');
        modeHint.hidden = side !== 'SELL';
        modeHint.textContent = sellTypes[type]?.[1] || '';
        const priceLabel = side === 'SELL' ? sellTypes[type]?.[0]
            : type === 'STOP_LOSS' || type === 'TAKE_PROFIT' ? 'Harga Pemicu' : 'Harga Limit';
        document.getElementById('order-price-label').textContent = `${priceLabel || 'Harga'} (${selectedInstrument.currency})`;
        const qtyLots = Number(inputOrderQty.value);
        const price = type === 'MARKET' ? Number(selectedInstrument.currentPriceRaw) : Number(inputOrderLimit.value);
        const reviewButton = document.getElementById('btn-submit-order');
        reviewButton.textContent = side === 'SELL' ? 'Tinjau jual' : side === 'BUY' ? 'Tinjau beli' : 'Pilih beli atau jual';
        if (clockSyncRunning || clockSyncBlocked) {
            reviewButton.disabled = true;
            estTotalDisplay.textContent = clockSyncRunning ? 'Memperbarui estimasi…' : 'Estimasi belum tersedia.';
            if (clockSyncRunning && !orderEstimateWaiting) {
                orderEstimateWaiting = true;
                clockSyncPromise.then(() => {
                    orderEstimateWaiting = false;
                    if (orderModal.classList.contains('active')) updateOrderEstimate();
                }, error => {
                    orderEstimateWaiting = false;
                    if (orderModal.classList.contains('active')) {
                        updateOrderEstimate();
                        document.getElementById('order-error').textContent = error.message;
                    }
                });
            }
            return;
        }
        const cur = selectedInstrument.currency || 'IDR';
        let cashObj = null;
        if (currentAccount?.id === latestSnapshot?.personalAccount?.id) {
            cashObj = latestSnapshot?.personalAccount?.cash?.[cur];
        } else if (currentAccount) {
            try { cashObj = bridgeResult('getPortfolio', currentAccount.id)?.cash?.[cur]; }
            catch (error) { /* The quote below reports actionable domain failures. */ }
        }
        document.getElementById('order-cash-avail').textContent = cashObj?.available || '-';
        document.getElementById('order-cash-reserved').textContent = cashObj?.reserved || '-';
        reviewButton.disabled = !side || !currentAccount || !Number.isSafeInteger(qtyLots) || qtyLots <= 0 || !(price > 0);
        if (reviewButton.disabled) { estTotalDisplay.textContent = 'Pilih sisi dan isi jumlah yang valid.'; return; }
        const draft = {accountId: currentAccount.id, instrumentId: selectedInstrument.id, side, type,
            quantity: qtyLots * selectedInstrument.lotSize, requestId: 'PREVIEW-TICKET'};
        if (!leverageLabel.hidden && Number(leverageSelect.value) > 1) draft.leverageMultiplier = Number(leverageSelect.value);
        if (type === 'LIMIT') draft.limitPrice = inputOrderLimit.value;
        if (type === 'STOP_LOSS' || type === 'TAKE_PROFIT') draft.triggerPrice = inputOrderLimit.value;
        try {
            const quote = bridgeResult('previewOrder', JSON.stringify(draft));
            const cashLabel = draft.leverageMultiplier
                ? `Modal sendiri ${formatMoney(quote.ownCashRaw, quote.currency)}`
                : side === 'BUY' ? `Kas diperlukan ${quote.requiredCash}` : `Estimasi penerimaan saat ini ${quote.estimatedCashImpact}`;
            estTotalDisplay.replaceChildren(node('strong', '', cashLabel),
                node('small', '', `Perkiraan terisi sekarang ${quote.estimatedFillQuantity} saham · biaya ${quote.estimatedFee}`));
            if (draft.leverageMultiplier) estTotalDisplay.append(node('small', '',
                `Pinjaman ${formatMoney(quote.marginPrincipalRaw, quote.currency)} · bunga 0,02% per hari game`));
        } catch (error) {
            reviewButton.disabled = true;
            estTotalDisplay.textContent = error.message || 'Estimasi belum dapat dimuat. Periksa input kembali.';
        }
    }
    document.querySelectorAll('input[name="order-type"]').forEach(option => option.addEventListener('change', () => {
        const type = selectedOrderType();
        const conditional = type === 'STOP_LOSS' || type === 'TAKE_PROFIT';
        const sell = document.querySelector('.side-btn[data-side="SELL"]');
        if (type !== 'MARKET' && (conditional || sell.classList.contains('active'))) inputOrderLimit.value = '';
        if (conditional && !sell.classList.contains('active')) sell.click();
        else updateOrderEstimate();
        orderTypesDialog.close();
    }));

    document.querySelectorAll('input[name="order-type"]').forEach(option => option.addEventListener('click', () => orderTypesDialog.close()));
    inputOrderQty.addEventListener('input', updateOrderEstimate);
    inputOrderLimit.addEventListener('input', updateOrderEstimate);

    let orderCapacityRequest = 0;
    document.getElementById('order-percent').addEventListener('input', async event => {
        const request = ++orderCapacityRequest, instrument = selectedInstrument;
        const ticketVersion = orderTicketVersion;
        const side = document.querySelector('.side-btn.active')?.dataset.side;
        const accountId = currentAccount?.id;
        const type = selectedOrderType(), limitPrice = inputOrderLimit.value, previousQuantity = inputOrderQty.value;
        const multiplier = leverageLabel.hidden ? 1 : Number(leverageSelect.value);
        const pct = Number(event.target.value);
        document.getElementById('order-percent-label').value = pct + '%';
        try {
            if (clockSyncRunning) await clockSyncPromise;
            if (request !== orderCapacityRequest || !instrument || ticketVersion !== orderTicketVersion || !side || !accountId
                    || clockSyncBlocked || accountId !== currentAccount?.id || type !== selectedOrderType()
                    || limitPrice !== inputOrderLimit.value || previousQuantity !== inputOrderQty.value
                    || side !== document.querySelector('.side-btn.active')?.dataset.side
                    || multiplier !== (leverageLabel.hidden ? 1 : Number(leverageSelect.value))) return;
            const capacity = multiplier > 1
                ? bridgeResult('getLeveragedOrderCapacity', accountId, instrument.id, multiplier)
                : bridgeResult('getOrderCapacity', accountId, instrument.id, side, type, limitPrice);
            const max = Number(capacity.maxLots) || 0;
            inputOrderQty.value = Math.floor(max * pct / 100);
            updateOrderEstimate();
        } catch (error) { document.getElementById('order-error').textContent = error.message; }
    });

    document.querySelectorAll('.side-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.side-btn').forEach(b => { b.classList.remove('active'); b.setAttribute('aria-pressed','false'); });
            btn.classList.add('active');
            btn.setAttribute('aria-pressed','true');
            updateOrderEstimate();
        });
    });

    document.getElementById('btn-submit-order').addEventListener('click', async () => {
        const ticketVersion = orderTicketVersion;
        if (clockSyncRunning) { try { await clockSyncPromise; } catch (error) { document.getElementById('order-error').textContent = error.message; return; } }
        if (!selectedInstrument || ticketVersion !== orderTicketVersion || clockSyncBlocked) return;
        const selectedSide = document.querySelector('.side-btn.active');
        const errorDisplay = document.getElementById('order-error');
        if (!selectedSide) { errorDisplay.textContent = 'Pilih beli atau jual terlebih dahulu.'; errorDisplay.focus(); return; }
        const side = selectedSide.dataset.side;
        const qtyLots = Number(inputOrderQty.value);
        const limitP = inputOrderLimit.value;
        inputOrderQty.setCustomValidity(Number.isSafeInteger(qtyLots) && qtyLots > 0 ? '' : 'Sebutkan jumlah unit bulat yang positif.');
        inputOrderLimit.setCustomValidity(selectedOrderType() === 'MARKET' || Number(limitP) > 0 ? '' : 'Harga perlu positif.');
        if (!inputOrderQty.reportValidity() || !inputOrderLimit.reportValidity()) return;
        const totalShares = qtyLots * selectedInstrument.lotSize;

        const type = selectedOrderType();
        const payload = {
            accountId: currentAccount && currentAccount.id,
            instrumentId: selectedInstrument.id,
            side, type,
            quantity: totalShares,
            requestId: generateSafeId('REQ-UI')
        };
        if (!leverageLabel.hidden && Number(leverageSelect.value) > 1) payload.leverageMultiplier = Number(leverageSelect.value);
        if (type === 'LIMIT') payload.limitPrice = limitP;
        if (type === 'STOP_LOSS' || type === 'TAKE_PROFIT') payload.triggerPrice = limitP;
        if (!bridge.previewOrder) {
            errorDisplay.textContent = 'Preview domain belum tersedia di browser pratinjau. Tidak ada order ekonomi yang dikirim.';
            errorDisplay.focus(); return;
        }
        try {
            const preview = JSON.parse(bridge.previewOrder(JSON.stringify(payload)));
            if (!preview.success) {
                errorDisplay.textContent = preview.message || 'Preview ditolak domain';
                errorDisplay.focus();
                showGameToast('error', 'Penempatan Order Ditolak', preview.message || 'Order ditolak oleh bursa / aturan risiko.');
                return;
            }
            if (payload.leverageMultiplier) payload.marginPrincipalRaw = preview.marginPrincipalRaw;
            showOrderReview(preview, payload);
        } catch (error) {
            errorDisplay.textContent = 'Preview gagal: ' + error.message;
            errorDisplay.focus();
            showGameToast('error', 'Gagal Menyiapkan Order', error.message || 'Kesalahan komunikasi bridge.');
        }
    });

    let searchDebounceTimer = null;
    let searchFilterFrame;
    document.getElementById('search-stock-input').addEventListener('input', () => {
        clearTimeout(searchDebounceTimer);
        cancelAnimationFrame(searchFilterFrame);
        setMarketListStatus(null);
        searchDebounceTimer = setTimeout(loadStocks, 250);
    });
    function updateMarketFilters() {
        clearTimeout(searchDebounceTimer);
        cancelAnimationFrame(searchFilterFrame);
        setMarketListStatus(null);
        searchFilterFrame = requestAnimationFrame(() => {
            searchFilterFrame = requestAnimationFrame(loadStocks);
        });
    }
    document.getElementById('filter-exchange-select').addEventListener('change', updateMarketFilters);
    document.getElementById('filter-sector-select').addEventListener('change', updateMarketFilters);
    document.getElementById('filter-list-select').addEventListener('change', updateMarketFilters);

    // Filter Chips 1-Sentuhan Pasar
    ['all', 'idx', 'us', 'watch'].forEach(k => {
        const chip = document.getElementById('chip-filter-' + k);
        if (chip) {
            chip.onclick = () => {
                document.querySelectorAll('.market-filter-card [data-filter]').forEach(button => {
                    button.classList.toggle('active', button === chip);
                    button.setAttribute('aria-pressed', String(button === chip));
                });
                const exSelect = document.getElementById('filter-exchange-select');
                const listSelect = document.getElementById('filter-list-select');
                if (k === 'all') { if (exSelect) exSelect.value = ''; if (listSelect) listSelect.value = 'all'; }
                else if (k === 'idx') { if (exSelect) exSelect.value = 'IDX'; if (listSelect) listSelect.value = 'all'; }
                else if (k === 'us') { if (exSelect) exSelect.value = 'US'; if (listSelect) listSelect.value = 'all'; }
                else if (k === 'watch') { if (exSelect) exSelect.value = ''; if (listSelect) listSelect.value = 'watchlist'; }
                updateMarketFilters();
            };
        }
    });

    const ipoBtn = document.getElementById('btn-ipo-center');
    if (ipoBtn) ipoBtn.addEventListener('click', () => {
        refreshSnapshot();
        if (latestSnapshot && latestSnapshot.recoveryRequired) return;
        openIpoCenter();
    });

    const multiBtn = document.getElementById('btn-multiasset');
    if (multiBtn) multiBtn.addEventListener('click', () => {
        refreshSnapshot();
        if (latestSnapshot && latestSnapshot.recoveryRequired) return;
        openMultiAssets();
    });

    document.getElementById('btn-order-history').addEventListener('click', openPortfolioOrders);

    function openCareerOverview() {
        if (deferViewRead(openCareerOverview)) return;
        refreshSnapshot();
        if (latestSnapshot && latestSnapshot.recoveryRequired) return;
        const panel = showFlow('Karier / misi');
        const career = latestSnapshot && latestSnapshot.career;
        if (!career) { flowText(panel, 'Progres', 'Snapshot karier domain belum tersedia.'); return; }
        metricCard(panel,'JABATAN SAAT INI',career.title,`Hari ${career.days} · Reputasi ${career.reputation}/100`);
        flowText(panel, 'Gaji per hari game', formatMoney(career.dailySalaryIdr));
        if (career.nextPromotion) {
            const next = career.nextPromotion;
            const progress = node('section', 'card');
            progress.append(node('h2', 'card-title', `Syarat ${next.title}`));
            flowText(progress, 'Hari game', `${career.days} dari ${next.days}`);
            flowText(progress, 'Reputasi', `${career.reputation} dari ${next.reputation}`);
            if (Number(next.netWorthIdr) > 0) flowText(progress, 'Kekayaan bersih',
                `${latestSnapshot.personalAccount?.netWorth || 'Belum tersedia'} dari ${formatMoney(next.netWorthIdr)}`);
            panel.append(progress);
        }
        const firstSalary = career.firstSalary;
        flowText(panel, 'Pembayaran gaji pertama', firstSalary
            ? `${formatMoney(firstSalary.amount)} · laporan ${firstSalary.reportDate} · penutupan hari game`
            : 'Jabatan yang sudah bergaji dibayar pada penutupan hari game, pukul 00.00 WIB game.');
        const claimable = career.missions.filter(mission => mission.completed && !mission.claimed);
        if (claimable.length) panel.append(node('h2', 'card-title', 'Misi siap diklaim'));
        const pending = career.missions.filter(mission => !mission.completed || mission.claimed);
        for (const mission of [...claimable, ...pending]) {
            if (mission === pending[0]) panel.append(node('h2', 'card-title', 'Misi lainnya'));
            const section = document.createElement('article'); section.className = 'card'; section.dataset.missionId = mission.id;
            const title = document.createElement('h2'); title.textContent = mission.title; section.append(title);
            flowText(section, 'Tujuan', mission.description);
            flowText(section, 'Status', mission.claimed ? 'Sudah diklaim' : mission.completed ? 'Selesai; dapat ditinjau untuk klaim' : 'Belum selesai');
            flowText(section, 'Imbalan misi', mission.reward);
            if (mission.completed && !mission.claimed && bridge.claimMission) {
                flowButton(section, `Tinjau klaim ${mission.id}`, () => {
                    const review = showFlow('Tinjau klaim misi', true);
                    flowText(review, 'Akun', currentAccount.name);
                    flowText(review, 'Misi', `${mission.id} · ${mission.title}`);
                    flowText(review, 'Imbalan misi', mission.reward);
                    flowText(review, 'Akibat', 'Imbalan masuk satu kali ke akun pribadi dan memperbarui reputasi.');
                    flowButton(review, 'Klaim imbalan', event => {
                        event.currentTarget.disabled = true;
                        try {
                            const result = JSON.parse(bridge.claimMission(mission.id));
                            const receipt = showFlow('Hasil klaim misi', true);
                            const status = flowText(receipt, 'Status', result.success ? result.status : 'DITOLAK');
                            if (result.success) playUiAccent(status);
                            flowText(receipt, 'Akun', `${currentAccount.name} (${currentAccount.id})`);
                            flowText(receipt, 'Misi', mission.id);
                            flowText(receipt, 'Imbalan misi', result.reward);
                            flowText(receipt, 'Pesan', result.message || 'Tercatat pada ledger akun pribadi');
                            refreshSnapshot();
                        } catch (error) { flowText(review, 'Klaim belum terkonfirmasi', 'Periksa status misi sebelum mencoba kembali.'); }
                    });
                });
            }
            panel.append(section);
        }
        flowText(panel, 'Progres', 'Misi dinilai dari transaksi dan posisi. Promosi diperiksa setelah klaim dan penutupan hari; XP tidak membuka fitur.');
    }
    document.getElementById('btn-career').addEventListener('click', openCareerOverview);

    document.getElementById('btn-reports').addEventListener('click', () => {
        refreshSnapshot();
        if (latestSnapshot && latestSnapshot.recoveryRequired) return;
        const panel = showFlow('Laporan tersimpan');
        playUiEntrance(panel, 160, 0);
        if (!bridge.getSessionReports) { flowText(panel, 'Laporan', 'Laporan belum dapat dimuat.'); return; }
        try {
            const reports = JSON.parse(bridge.getSessionReports());
            if (!reports.length) flowText(panel, 'Laporan', 'Belum ada hari yang ditutup. Membuka halaman ini tidak menutup sesi.');
            reports.forEach(report => flowButton(panel, `Laporan ${report.date} · ${report.investmentPnL}`, () => {
                const detail = showFlow('Laporan hari');
                playUiEntrance(detail, 160, 0);
                flowText(detail, 'Tanggal / akun', `${report.date} / ${report.accountId}`);
                flowText(detail, 'NAV awal', report.startingNetWorth);
                flowText(detail, 'NAV akhir sebelum gaji penutupan', report.endingNetWorth);
                flowText(detail, 'Arus noninvestasi sebelum gaji penutupan', report.nonInvestmentFlows);
                flowText(detail, 'Hasil investasi (neto biaya; arus noninvestasi dipisah)', report.investmentPnL);
                flowText(detail, 'Biaya tercakup pada hasil di atas', report.fees);
                flowText(detail, 'Gaji uang game', report.salary);
                flowText(detail, 'Jumlah fill', report.fills);
                flowText(detail, 'Catatan', report.note);
                flowText(detail, 'Batas', 'Data laporan penutupan sesi harian bursa saham.');
            }));
        } catch (error) { flowText(panel, 'Laporan gagal dimuat', error.message); }
    });

    function openEntryPicker() {
        const panel = showFlow('Mulai & kelola permainan');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Informasi', 'Kelola sesi permainan trading saham. Anda dapat melanjutkan checkpoint aktif, memulai karir baru, atau mempelajari panduan bermain.');

        const slotSection = document.createElement('section');
        slotSection.className = 'card';
        const slotTitle = document.createElement('h2');
        slotTitle.className = 'card-title';
        slotTitle.textContent = 'Slot simpanan aktif';
        slotSection.append(slotTitle);

        refreshSnapshot();
        if (latestSnapshot && latestSnapshot.personalAccount) {
            const acc = latestSnapshot.personalAccount;
            flowText(slotSection, 'Akun aktif', `${acc.name} (${acc.id})`);
            flowText(slotSection, 'Mode simulasi', latestSnapshot.gameMode || 'Bursa Saham Utama');
            flowText(slotSection, 'Kas tersedia IDR', acc.cash.IDR.available);
            flowText(slotSection, 'Kas tersedia USD', acc.cash.USD.available);
            flowText(slotSection, 'Total ekuitas/portofolio', acc.netWorth);
        } else {
            flowText(slotSection, 'Status slot', 'Belum ada profil aktif.');
        }

        flowButton(slotSection, 'Lanjutkan sesi aktif (Resume)', () => {
            closeFlow();
            switchTab('beranda');
        });
        panel.append(slotSection);

        const newGameSection = document.createElement('section');
        newGameSection.className = 'card';
        const newGameTitle = document.createElement('h2');
        newGameTitle.className = 'card-title';
        newGameTitle.textContent = 'Mulai permainan baru';
        newGameSection.append(newGameTitle);
        flowText(newGameSection, 'Profil baru', 'Konfigurasikan modal awal dan mode pasar untuk memulai siklus karir dari nol.');
        flowButton(newGameSection, 'Konfigurasi permainan baru', () => {
            openNewGameModal();
        });
        panel.append(newGameSection);

        const tutSection = document.createElement('section');
        tutSection.className = 'card';
        const tutTitle = document.createElement('h2');
        tutTitle.className = 'card-title';
        tutTitle.textContent = 'Panduan Bermain & Bantuan';
        tutSection.append(tutTitle);
        flowText(tutSection, 'Tutorial', 'Pelajari alur pasar, pembacaan order book, tiket beli/jual, mitigasi risiko, dan evaluasi harian.');
        flowButton(tutSection, 'Buka panduan bermain', () => {
            openTutorialModal();
        });
        panel.append(tutSection);
    }

    function openNewGameModal() {
        if (deferViewRead(openNewGameModal, ...arguments)) return;
        const panel = showFlow('Mulai permainan baru', true);
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Peringatan', 'Memulai permainan baru akan mereset kas, portofolio, dan slot simpanan lokal ke kondisi awal.');

        const formCard = document.createElement('section');
        formCard.className = 'card';
        const h = document.createElement('h2');
        h.className = 'card-title';
        h.textContent = 'Pengaturan modal awal & mode';
        formCard.append(h);

        const capitalLabel = document.createElement('label');
        capitalLabel.htmlFor = 'newgame-capital-select';
        capitalLabel.textContent = 'Pilih tingkat modal awal';
        const capitalSelect = document.createElement('select');
        capitalSelect.id = 'newgame-capital-select';
        capitalSelect.className = 'input-field';

        [
            { value: '10000000', label: 'Rp 10.000.000 · Mode Penantang (Hard)' },
            { value: '50000000', label: 'Rp 50.000.000 · Mode Standar (Normal)' },
            { value: '250000000', label: 'Rp 250.000.000 · Mode Taipan Warisan (Sultan)' }
        ].forEach(opt => {
            const el = document.createElement('option');
            el.value = opt.value;
            el.textContent = opt.label;
            if (opt.value === '50000000') el.selected = true;
            capitalSelect.append(el);
        });

        const modeLabel = document.createElement('label');
        modeLabel.textContent = 'Mode pasar';
        const modeInfo = document.createElement('p');
        modeInfo.style.fontWeight = 'bold';
        modeInfo.textContent = 'Bursa Saham Utama (Simulasi Terpadu IDX & US)';

        const alertText = document.createElement('p');
        alertText.setAttribute('role', 'alert');

        const startBtn = document.createElement('button');
        startBtn.className = 'btn-primary';
        startBtn.textContent = 'Mulai perjalanan karir baru';
        startBtn.onclick = () => {
            if (!bridge.startNewGame) {
                alertText.textContent = 'Layanan permainan baru belum tersedia.';
                alertText.style.color = 'var(--negative)';
                return;
            }
            const cap = Number(capitalSelect.value);
            try {
                const res = JSON.parse(bridge.startNewGame(JSON.stringify({ mode: 'INTERNAL_MARKET', initialCapital: cap })));
                if (!res.success) throw new Error(res.message);
                closeFlow();
                refreshSnapshot();
                switchTab('beranda');
            } catch (err) {
                alertText.textContent = 'Gagal memulai permainan: ' + err.message;
                alertText.style.color = 'var(--negative)';
            }
        };

        formCard.append(capitalLabel, capitalSelect, modeLabel, modeInfo, alertText, startBtn);
        panel.append(formCard);
    }

    function openAbsenceReportModal(report) {
        if (deferViewRead(openAbsenceReportModal, ...arguments)) return;
        if (!report || !(Number(report.daysAbsent) > 0 || report.companyOnly)) return;
        const panel = showFlow('Laporan Ketidakhadiran', true);

        const card = node('section', 'card');
        card.style.cssText = 'background:linear-gradient(135deg, rgba(227,189,127,0.12) 0%, rgba(18,23,40,0.98) 100%); border:1.5px solid var(--border-interactive); padding:18px 16px; border-radius:14px; text-align:center; box-sizing:border-box; width:100%;';

        const pnlPositive = report.pnlPositive !== false && !String(report.pnl).startsWith('-');
        const pnlColor = pnlPositive ? 'var(--positive)' : 'var(--negative)';

        if (!report.companyOnly) card.innerHTML = `
            <div style="font-size:2.2rem; margin-bottom:6px;">🏛️</div>
            <h2 style="color:#FFF; font-size:1.25rem; margin-bottom:4px;">Laporan Ketidakhadiran Direksi</h2>
            <p style="color:var(--text-secondary); font-size:0.82rem; margin-bottom:14px;">
                Anda telah absen selama <strong>${report.daysAbsent} hari bursa</strong> (${report.realHours || 'beberapa'} jam waktu nyata).
            </p>

            <div style="background:var(--surface-raised); border-radius:10px; padding:12px; margin-bottom:14px; text-align:left;">
                <div class="data-row"><span>Periode Absen</span><strong>${report.startDate} → ${report.endDate}</strong></div>
                <div class="data-row"><span>Kekayaan Sebelum Absen</span><strong>${report.startingNetWorth}</strong></div>
                <div class="data-row"><span>Kekayaan Terkini</span><strong>${report.endingNetWorth}</strong></div>
                <div class="data-row" style="margin-top:6px; padding-top:6px; border-top:1px dashed var(--divider);">
                    <span style="font-weight:700;">Perubahan Nilai Bersih</span>
                    <strong style="color:${pnlColor}; font-size:1.05rem; font-weight:700;">${report.pnl}</strong>
                </div>
            </div>

            <div style="background:rgba(0,0,0,0.25); border-radius:8px; padding:10px 12px; font-size:0.78rem; color:var(--text-secondary); text-align:left; margin-bottom:14px;">
                • Kas likuid saat ini: <strong style="color:var(--text);">${report.cashAvailable || 'Tersedia'}</strong><br>
                • Transaksi order pasar dan fluktuasi harga telah diselaraskan.<br>
            </div>
        `;

        if (Number(report.companyOperations?.days) > 0) {
            const businessReport = node('details');
            businessReport.open = true;
            businessReport.append(node('summary', '', 'Ringkasan selama pergi'));
            if (report.companyOperations.startDate && report.companyOperations.endDate)
                flowText(businessReport, 'Periode usaha', `${report.companyOperations.startDate} → ${report.companyOperations.endDate}`);
            flowText(businessReport, 'Hari usaha diproses', String(report.companyOperations.days) + ' hari');
            flowText(businessReport, 'Arus kas operasi', companyCashflowLabel(report.companyOperations));
            flowText(businessReport, 'Kas pribadi', formatMoney(report.companyOperations.personalCash));
            flowText(businessReport, 'Kekayaan bersih', formatMoney(report.companyOperations.netWorth));
            for (const company of report.companyOperations.businesses || []) {
                const current = node('section', 'card');
                current.append(node('h3', 'card-title', company.name));
                flowText(current, 'Kas usaha', formatMoney(company.cash));
                flowText(current, 'Tunggakan gaji', formatMoney(company.arrears));
                if (company.fundingShortfallSince) flowText(current, 'Kekurangan kas sejak', company.fundingShortfallSince);
                if (!company.operating) flowText(current, 'Status usaha', 'Operasi berhenti.');
                flowButton(current, 'Lihat keuangan usaha', () => {
                    if (bridge.dismissAbsenceReport) bridge.dismissAbsenceReport();
                    closeFlow();
                    refreshSnapshot();
                    switchTab('firma');
                    const detail = latestSnapshot?.companySummaries?.find(item => item.id === company.id);
                    if (detail) openCompanyDetailModal(detail, 'keuangan');
                });
                businessReport.append(current);
            }
            card.append(businessReport);
        }

        const btnRow = node('div');
        btnRow.style.cssText = 'display:flex; gap:10px; flex-direction:column;';
        
        const marketBtn = flowButton(btnRow, 'Buka Pasar & Investasikan Laba ↗', () => {
            if (bridge.dismissAbsenceReport) {
                try { bridge.dismissAbsenceReport(); } catch(e) {}
            }
            closeFlow();
            refreshSnapshot();
            switchTab('pasar');
        });

        flowButton(btnRow, 'Lanjutkan ke Beranda ➔', () => {
            if (bridge.dismissAbsenceReport) {
                try { bridge.dismissAbsenceReport(); } catch(e) {}
            }
            closeFlow();
            refreshSnapshot();
            loadHomeMarket();
        });

        card.append(btnRow);
        panel.append(card);
        playUiEntrance(card);
    }

    function checkAndShowAbsenceReport() {
        if (flowPanel || clockSyncRunning || startupPending || clockSyncBlocked) return;
        if (!bridge.getAbsenceReport) return;
        try {
            const raw = bridge.getAbsenceReport();
            if (!raw) return;
            const rep = JSON.parse(raw);
            if (rep && rep.hasReport && !rep.silent && (Number(rep.daysAbsent) > 0 || rep.companyOnly)) {
                setTimeout(() => { if (!flowPanel) openAbsenceReportModal(rep); }, 300);
            }
        } catch(e) {}
    }

    function openWelcomeModal() {
        if (deferViewRead(openWelcomeModal, ...arguments)) return;
        if (flowPanel) return;
        const panel = showFlow('Selamat Datang di Game Saham');
        playUiEntrance(panel, 160, 0);
        const hero = node('section', 'card');
        hero.style.cssText = 'background:linear-gradient(135deg,#2A2117 0%,#171513 100%); border:1.5px solid rgba(212,175,55,0.4); text-align:center; padding:20px;';
        hero.innerHTML = `
            <div style="font-size:2.2rem; margin-bottom:8px;">🏛️</div>
            <h2 style="color:#FFD700; margin:0 0 6px 0; font-size:1.3rem;">Selamat Datang, Taipan Saham!</h2>
            <p style="color:var(--text-secondary); font-size:0.88rem; margin:0 0 16px 0;">Perjalananmu membangun imperium finansial dimulai hari ini.</p>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; text-align:left; margin-bottom:16px;">
                <div style="background:rgba(0,0,0,0.35); padding:10px; border-radius:8px;">
                    <small style="color:var(--text-muted); font-weight:700;">MODAL AWAL</small><br>
                    <strong style="color:#10B981; font-size:1rem;">Rp 50.000.000</strong>
                </div>
                <div style="background:rgba(0,0,0,0.35); padding:10px; border-radius:8px;">
                    <small style="color:var(--text-muted); font-weight:700;">WAKTU GAME</small><br>
                    <strong style="color:#FFDF80; font-size:1rem;">48× Otomatis</strong>
                </div>
            </div>
            <p style="font-size:0.82rem; color:var(--text-muted); text-align:left; line-height:1.4; margin:0 0 16px 0;">
                • 1 hari game berlangsung sekitar 30 menit waktu nyata.<br>
                • Bursa IDX dan US buka <strong>24 jam</strong>; hari berganti pukul 00.00 WIB.<br>
                • Waktu dan transaksi tetap berjalan dan direkonsiliasi saat game ditutup.
            </p>
        `;
        flowButton(hero, 'Mulai Menjelajahi Pasar ➔', () => {
            try { localStorage.setItem('game_welcome_shown', 'true'); } catch(e) {}
            closeFlow();
            switchTab('pasar');
        });
        panel.append(hero);
    }

    function openInteractiveTutorialModal() {
        if (deferViewRead(openInteractiveTutorialModal, ...arguments)) return;
        const panel = showFlow('Panduan tutorial interaktif');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Pengantar', 'Pelajari alur trading dan karier. Hasil transaksi bergantung pada harga, likuiditas, biaya dan keputusanmu.');

        const steps = [
            {
                step: '1. Dunia game berjalan otomatis 48×',
                desc: '1 hari game berlangsung sekitar 30 menit nyata. IDX dan US buka 24 jam; hari berganti pukul 00.00 WIB. Progres saat aplikasi ditutup direkonsiliasi ketika kamu kembali.',
                action: 'Buka Pasar',
                handler: () => {
                    closeFlow();
                    switchTab('pasar');
                }
            },
            {
                step: '2. Pembacaan Order Book Bid & Ask',
                desc: 'Order Book menampilkan antrean beli (Bid) dan antrean jual (Ask) terbaik. Kuotasi bergerak dinamis berdasarkan permintaan pasar dan kuotasi Market Maker.',
                action: 'Buka Menu Pasar',
                handler: () => {
                    closeFlow();
                    switchTab('pasar');
                }
            },
            {
                step: '3. Tiket Order & Eksekusi',
                desc: 'Limit mengantre pada harga yang ditentukan. Market memakai likuiditas yang tersedia; jumlah dan harga fill bisa berbeda dari perkiraan.',
                action: 'Buka Tiket Order Saham',
                handler: () => {
                    closeFlow();
                    switchTab('pasar');
                    try {
                        const stocks = JSON.parse(bridge.getInstruments('', '', null, true));
                        if (stocks && stocks.length > 0) openOrderTicket(stocks[0]);
                    } catch (e) {}
                }
            },
            {
                step: '4. Portofolio, Risiko & Margin',
                desc: 'Pantau posisi terbuka, keuntungan/kerugian mengambang, serta fasilitas pinjaman margin multi-mata uang IDR dan USD dengan batas rasio kesehatan ekuitas.',
                action: 'Periksa Portofolio & Risiko',
                handler: () => {
                    closeFlow();
                    switchTab('aset');
                }
            },
            {
                step: '5. Penutupan Hari Otomatis & Rekapitulasi Karir',
                desc: 'Bursa IDX buka 24 jam setiap hari game. Hari pasar dan mutasi perdagangan bergulir secara otomatis 48× tanpa perlu penutupan manual; rekapitulasi gaji, bunga harian, dan evaluasi karir langsung diproses otomatis saat pergantian hari.',
                action: 'Lihat Evaluasi Karir & Misi',
                handler: () => {
                    closeFlow();
                    document.getElementById('btn-career').click();
                }
            }
        ];

        steps.forEach(s => {
            const card = document.createElement('article');
            card.className = 'card';
            const h = document.createElement('h3');
            h.textContent = s.step;
            card.append(h);
            flowText(card, 'Panduan', s.desc);
            if (s.action && s.handler) {
                flowButton(card, s.action, s.handler);
            }
            panel.append(card);
        });
    }

    const entryGameBtn = document.getElementById('btn-entry-game');
    if (entryGameBtn) entryGameBtn.addEventListener('click', openEntryPicker);

    function openAchievementsModal() {
        if (deferViewRead(openAchievementsModal)) return;
        const panel = showFlow('Level & Pencapaian');
        playUiEntrance(panel, 160, 0);
        if (!bridge.getPlayerProgress) {
            flowText(panel, 'Progres', 'Progres pemain belum dapat dimuat.');
            return;
        }
        try {
            const prog = JSON.parse(bridge.getPlayerProgress());
            metricCard(panel, 'PROGRES PEMAIN', `Level ${prog.level}`,`${prog.achievementsUnlocked}/${prog.totalAchievements} badge diraih`);
            flowText(panel, 'Total XP', `${prog.currentXp} XP (${prog.xpInCurrentLevel} / ${prog.levelSpanXp} XP menuju Level ${prog.level + 1})`);

            // Progress bar
            const track = document.createElement('div');
            track.className = 'xp-track';
            track.setAttribute('role', 'progressbar');
            track.setAttribute('aria-valuenow', prog.xpInCurrentLevel);
            track.setAttribute('aria-valuemin', 0);
            track.setAttribute('aria-valuemax', prog.levelSpanXp);
            const fill = document.createElement('span');
            const pct = Math.min(100, Math.max(0, (prog.xpInCurrentLevel / (prog.levelSpanXp || 1)) * 100));
            fill.style.width = `${pct}%`;
            track.appendChild(fill);
            panel.appendChild(track);

            flowText(panel, 'Pencapaian Terbuka', `${prog.achievementsUnlocked} dari ${prog.totalAchievements} selesai`);

            // Filter buttons
            const filterWrap = document.createElement('div');
            filterWrap.className = 'filter-chips';
            filterWrap.style.gap = '8px';
            filterWrap.style.margin = '12px 0';
            let currentFilter = 'all';

            const grid = document.createElement('div');
            grid.className = 'achievement-grid';

            function renderAchievements() {
                grid.innerHTML = '';
                const filtered = (prog.achievements || []).filter(a => {
                    if (currentFilter === 'open') return a.unlocked;
                    if (currentFilter === 'locked') return !a.unlocked;
                    return true;
                });

                if (!filtered.length) emptyState(grid,'Belum ada badge pada kategori ini','Lanjutkan misi dan aktivitas untuk membangun progres.');
                filtered.forEach(a => {
                    const card = document.createElement('article');
                    card.className = `achievement-card ${a.unlocked ? '' : 'locked'}`;
                    card.append(node('span', `change-pill ${a.unlocked ? 'positive' : ''}`, a.unlocked ? 'Terbuka' : 'Dalam proses'), node('h3', '', a.name), node('p', '', a.desc));
                    flowText(card, 'Progres', a.progress);
                    flowText(card, 'Hadiah XP', a.xp);
                    grid.appendChild(card);
                });
            }

            ['all', 'open', 'locked'].forEach(f => {
                const btn = document.createElement('button');
                btn.className = 'btn-secondary';
                btn.style.flex = '1';
                btn.textContent = f === 'all' ? 'Semua' : f === 'open' ? 'Terbuka' : 'Dalam Proses';
                btn.setAttribute('aria-pressed',String(f === currentFilter));
                btn.onclick = () => {
                    currentFilter = f;
                    [...filterWrap.children].forEach(child => child.setAttribute('aria-pressed',String(child === btn)));
                    renderAchievements();
                };
                filterWrap.appendChild(btn);
            });

            panel.appendChild(filterWrap);
            panel.appendChild(grid);
            renderAchievements();

            panel.append(node('p','notice','Badge memberi XP. Pembukaan fitur tetap mengikuti jabatan karier.'));
        } catch (e) {
            flowText(panel, 'Gagal memuat progres', e.message);
        }
    }

    function openAvatarCustomizerModal() {
        if (deferViewRead(openAvatarCustomizerModal, ...arguments)) return;
        openAvatarPickerModal('frame');
    }

    function openResearchBoostersModal(changedBoosterId = null) {
        if (deferViewRead(openResearchBoostersModal, changedBoosterId)) return;
        const panel = showFlow('Fasilitas Trading');
        if (changedBoosterId == null) playUiEntrance(panel, 160, 0);
        panel.append(node('p', 'notice', 'Fasilitas tambahan untuk aktivitas trading. Periksa manfaat dan sisa penggunaan sebelum mengaktifkan.'));

        if (!bridge.getResearchBoosters) {
            flowText(panel, 'Status', 'Layanan kartu booster belum tersedia.');
            return;
        }

        try {
            const boosters = JSON.parse(bridge.getResearchBoosters());
            boosters.forEach(b => {
                const card = document.createElement('section');
                card.className = 'booster-card';
                card.style.cssText = 'margin:0; padding:20px 0; border-bottom:1px solid var(--border);';
                const labels = {
                    NEWS_ACCURACY: ['Analisis berita', 'Riset analis tambahan'],
                    FEE_DISCOUNT: ['Biaya transaksi', 'Bebas komisi broker'],
                    MARGIN_EXPAND: ['Pembiayaan', 'Tambahan plafon pinjaman']
                };
                const [category, title] = labels[b.type] || ['Fasilitas trading', b.title];
                // ponytail: only the fee benefit has an economic consumer in this source snapshot.
                const supported = b.type === 'FEE_DISCOUNT';
                const state = !supported ? 'Belum tersedia' : b.remainingUses <= 0 ? 'Habis' : b.isActive ? 'Aktif' : 'Siap digunakan';

                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                        <span style="color:var(--text-secondary);">${category}</span>
                        <span style="color:${supported && b.isActive ? 'var(--positive)' : 'var(--text-secondary)'};">${state}</span>
                    </div>
                    <h3 style="font-size:1.05rem; color:var(--text); font-weight:700; margin:10px 0;">${title}</h3>
                    <p style="color:var(--text-secondary); margin:0 0 12px; line-height:1.5;">${supported ? 'Komisi broker dibebaskan untuk order berikutnya. Pajak penjualan tetap berlaku.' : 'Efek fasilitas ini belum diterapkan pada perhitungan game.'}</p>
                    ${supported ? `<div class="section-heading"><span>Sisa penggunaan</span><strong>${b.remainingUses} order</strong></div>` : ''}
                `;

                if (supported && !b.isActive && b.remainingUses > 0) {
                    const actBtn = document.createElement('button');
                    actBtn.className = 'btn-primary';
                    actBtn.style.cssText = 'width:100%; min-height:40px; margin-top:10px; font-weight:700; font-size:0.8rem;';
                    actBtn.textContent = 'Aktifkan bebas komisi';
                    actBtn.onclick = () => {
                        try {
                            bridgeResult('activateResearchBooster', b.boosterId);
                            showGameToast('success', 'Fasilitas aktif', 'Bebas komisi broker telah diaktifkan.');
                            refreshSnapshot();
                            openResearchBoostersModal(b.boosterId);
                        } catch(err) { alert('Gagal mengaktifkan booster: ' + err.message); }
                    };
                    card.appendChild(actBtn);
                } else if (supported && b.isActive) {
                    const activeP = document.createElement('p');
                    activeP.style.cssText = 'color:var(--positive); font-weight:700; font-size:0.78rem; margin-top:8px;';
                    activeP.textContent = 'Diterapkan otomatis pada order berikutnya.';
                    card.appendChild(activeP);
                }

                panel.appendChild(card);
                if (changedBoosterId === b.boosterId && b.isActive) playUiAccent(card);
            });
        } catch(e) {
            flowText(panel, 'Galat', e.message);
        }
    }

    function openTechTreeModal(changedNodeId = null) {
        if (deferViewRead(openTechTreeModal, changedNodeId)) return;
        const panel = showFlow('Teknologi & Automasi Trading');
        if (changedNodeId == null) playUiEntrance(panel, 160, 0);
        panel.append(node('p', 'notice', 'Buka teknologi untuk membantu analisis harga, mengurangi komisi broker, atau menambah kapasitas dana kelolaan. Biaya riset dibayar satu kali saat teknologi dibuka.'));

        if (!bridge.getTechTree) {
            flowText(panel, 'Status', 'Layanan teknologi trading belum tersedia.');
            return;
        }

        try {
            const nodes = JSON.parse(bridge.getTechTree());
            nodes.forEach(n => {
                const detail = {
                    'TECH-ALGO-1': 'Membuka sinyal beli, jual, atau tahan berdasarkan perubahan harga harian.',
                    'TECH-ALGO-2': 'Menambah kepekaan sinyal algoritma terhadap perubahan harga harian.',
                    'TECH-EFF-1': 'Mengurangi komisi broker secara otomatis pada transaksi saham.',
                    'TECH-SCALE-1': 'Menambah kapasitas dana kelolaan pada mandat klien.'
                };
                const catMap = {
                    'ALGO': 'Algoritma Trading',
                    'ALGORITHM': 'Algoritma Trading',
                    'EFF': 'Efisiensi Biaya',
                    'EFFICIENCY': 'Efisiensi Biaya',
                    'SCALE': 'Skala Dana Kelolaan'
                };
                const catLabel = catMap[n.category] || n.category || 'Teknologi';
                const benefit = {
                    SIGNAL_ACCURACY: 'Akurasi sinyal trading',
                    BROKER_FEE_REDUCTION: 'Diskon komisi broker',
                    AUM_CAPACITY_BOOST: 'Tambahan kapasitas dana kelolaan'
                };
                const card = document.createElement('section');
                card.className = 'card tech-node-card';
                card.style.cssText = 'margin-bottom:12px; border:1px solid rgba(153, 69, 255, 0.35); background:linear-gradient(135deg, rgba(153, 69, 255, 0.08) 0%, rgba(18, 23, 40, 0.95) 100%); border-radius:12px; padding:14px;';

                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                        <span class="m-tag neutral" style="font-size:0.68rem; font-weight:700;">Tier ${n.tierLevel} · ${catLabel}</span>
                        <span class="m-tag ${n.isUnlocked ? 'pos' : 'neutral'}" style="font-weight:700;">${n.isUnlocked ? '✓ TERBUKA' : 'TERKUNCI'}</span>
                    </div>
                    <h3 style="font-size:1.05rem; color:#FFF; font-weight:700; margin:0 0 6px;">${n.nodeName}</h3>
                    <p style="color:var(--text-secondary);line-height:1.5;margin:8px 0 12px;">${detail[n.nodeId] || 'Manfaat teknologi mengikuti efek yang tercantum di bawah.'}</p>
                    <div style="background:rgba(20,241,149,0.1); border:1px solid rgba(20,241,149,0.25); border-radius:8px; padding:6px 10px; margin-bottom:8px; font-size:0.75rem; color:var(--positive);">
                        <b>${benefit[n.statBonusType] || 'Manfaat teknologi'}:</b> ${n.statBonusType === 'BROKER_FEE_REDUCTION' ? '' : '+'}${n.statBonusValue}%
                    </div>
                    <div style="font-size:0.78rem; color:var(--text-secondary);">Biaya Riset: <b style="color:var(--gold);">${n.upgradeCost}</b></div>
                `;

                if (!n.isUnlocked) {
                    const upBtn = document.createElement('button');
                    upBtn.className = 'btn-primary';
                    upBtn.style.cssText = 'width:100%; min-height:40px; margin-top:10px; font-weight:700; font-size:0.8rem;';
                    upBtn.textContent = 'Buka Teknologi Ini (' + n.upgradeCost + ')';
                    upBtn.onclick = () => {
                        try {
                            const res = JSON.parse(bridge.upgradeTechNode(n.nodeId));
                            if (res.success === false) {
                                alert('Gagal: ' + (res.message || 'Syarat teknologi atau saldo kas tidak mencukupi'));
                                return;
                            }
                            alert(`Teknologi ${res.nodeName || n.name} berhasil diaktifkan!`);
                            refreshSnapshot();
                            openTechTreeModal(n.nodeId);
                        } catch(err) { alert('Gagal: ' + err.message); }
                    };
                    card.appendChild(upBtn);
                }

                panel.appendChild(card);
                if (changedNodeId === n.nodeId && n.isUnlocked) playUiAccent(card);
            });
        } catch(e) {
            flowText(panel, 'Galat', e.message);
        }
    }

    function openHeadhuntingModal(changedCandidateId = null) {
        if (deferViewRead(openHeadhuntingModal, changedCandidateId)) return;
        const panel = showFlow('Bursa Rekrutmen Eksekutif');
        if (changedCandidateId == null) playUiEntrance(panel, 160, 0);
        flowText(panel, 'Rekrutmen Eksekutif', 'Rekrut manajer investasi bintang untuk mendongkrak return bisnis Anda.');

        if (!bridge.getHeadhuntingCandidates) {
            flowText(panel, 'Status', 'Layanan headhunting belum tersedia.');
            return;
        }

        try {
            const cands = JSON.parse(bridge.getHeadhuntingCandidates());
            cands.forEach(c => {
                const card = document.createElement('section');
                card.className = 'card headhunt-card';
                card.style.cssText = 'margin-bottom:12px; border:1px solid rgba(255, 184, 0, 0.35); background:linear-gradient(135deg, rgba(255, 184, 0, 0.08) 0%, rgba(18, 23, 40, 0.95) 100%);';

                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                        <span class="eyebrow" style="color:var(--gold); font-weight:700;">RATING: ${c.skillRating} / 100</span>
                        <span class="badge" style="background:${c.isHired ? 'rgba(20, 241, 149, 0.18)' : 'rgba(255, 184, 0, 0.18)'}; color:${c.isHired ? 'var(--teal)' : 'var(--gold)'}; font-weight:700;">${c.statusLabel}</span>
                    </div>
                    <h3 style="font-size:1.1rem; color:#FFF; margin:0 0 4px;">${c.name}</h3>
                    <p style="font-size:0.8rem; color:var(--text-muted); margin:0 0 8px;">${c.roleTitle} · Majikan: ${c.currentEmployer}</p>
                    <div class="data-row"><span>Biaya Jasa Headhunter</span><strong>${c.poachCost}</strong></div>
                    <div class="data-row"><span>Ekspektasi Gaji Bulanan</span><strong>${c.expectedSalary}</strong></div>
                `;

                if (!c.isHired) {
                    const poachBtn = document.createElement('button');
                    poachBtn.className = 'btn-primary';
                    poachBtn.style.marginTop = '10px';
                    poachBtn.textContent = 'Bajak ' + c.name;
                    poachBtn.onclick = () => {
                        try {
                            const res = JSON.parse(bridge.poachStaffCandidate(c.candidateId));
                            if (res.success === false) {
                                showGameToast('info', 'Gagal Membajak Staf', res.message || 'Biaya jasa atau saldo kas tidak mencukupi.');
                                return;
                            }
                            showGameToast('success', 'Staf Berhasil Direkrut!', `${res.name || c.name} berhasil dibajak ke firma Anda.`);
                            refreshSnapshot();
                            openHeadhuntingModal(c.candidateId);
                        } catch(err) {
                            showGameToast('info', 'Gagal Membajak Staf', err.message);
                        }
                    };
                    card.appendChild(poachBtn);
                }

                panel.appendChild(card);
                if (changedCandidateId === c.candidateId && c.isHired) playUiAccent(card);
            });
        } catch(e) {
            flowText(panel, 'Galat', e.message);
        }
    }

    function openDailyStreakModal() {
        if (deferViewRead(openDailyStreakModal, ...arguments)) return;
        const panel = showFlow('Disiplin Harian & Bonus');
        playUiEntrance(panel, 160, 0);
        flowText(panel, 'Bonus Kehadiran', 'Masuk dan bertransaksi setiap sesi bursa untuk bonus modal harian hingga 2x lipat.');

        if (!bridge.getDailyStreak) {
            flowText(panel, 'Status', 'Layanan streak harian belum tersedia.');
            return;
        }

        try {
            const streak = JSON.parse(bridge.getDailyStreak());
            const card = node('section', 'card');
            card.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                    <span class="eyebrow" style="color:#FF7300; font-weight:700;">🔥 ${streak.statusLabel}</span>
                    <span class="badge" style="background:rgba(255, 115, 0, 0.18); color:#FF7300; font-weight:700;">Bonus ${streak.rewardMultiplier}</span>
                </div>
                <div class="data-row"><span>Streak Saat Ini</span><strong>${streak.currentStreak} Hari Beruntun</strong></div>
                <div class="data-row"><span>Rekor Streak Terpanjang</span><strong>${streak.longestStreak} Hari</strong></div>
                <div class="data-row"><span>Pengali Hadiah Modal</span><strong style="color:var(--teal);">${streak.rewardMultiplier}</strong></div>
                <p class="notice" style="margin-top:10px; font-size:0.8rem;">Pertahankan disiplin trading harian Anda. Melewatkan 1 hari pasar akan memicu Broken Streak dan mereset pengali kembali ke awal.</p>
            `;
            panel.append(card);
        } catch(e) { flowText(panel, 'Galat', e.message); }
    }

    function openSectorDominanceModal() {
        if (deferViewRead(openSectorDominanceModal, ...arguments)) return;
        const panel = showFlow('Dominasi Sektor Industri');
        flowText(panel, 'Dominasi Industri', 'Kuasai >25% saham satu sektor untuk diskon komisi 25% dan hak veto.');

        if (!bridge.getSectorDominance) {
            flowText(panel, 'Status', 'Layanan dominasi sektor belum tersedia.');
            return;
        }

        try {
            const sectors = JSON.parse(bridge.getSectorDominance());
            sectors.forEach(s => {
                const card = node('section', 'card');
                card.style.marginBottom = '10px';
                if (s.isDominant) {
                    card.style.borderColor = 'rgba(20, 241, 149, 0.4)';
                    card.style.background = 'linear-gradient(135deg, rgba(20, 241, 149, 0.08) 0%, rgba(18, 23, 40, 0.95) 100%)';
                }
                card.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                        <span class="eyebrow" style="color:${s.isDominant ? 'var(--teal)' : 'var(--text-muted)'}; font-weight:700;">${s.title}</span>
                        <span class="badge" style="background:${s.isDominant ? 'rgba(20, 241, 149, 0.18)' : 'rgba(255, 255, 255, 0.08)'}; color:${s.isDominant ? 'var(--teal)' : 'var(--text-muted)'};">${s.isDominant ? 'PENGUASA' : 'REGULER'}</span>
                    </div>
                    <h3 style="font-size:1.05rem; color:#FFF; margin:0 0 6px;">${s.sectorName}</h3>
                    <div class="data-row"><span>Porsi Kepemilikan Pemain</span><strong>${s.playerOwnershipPct} (Ambang: 25.00%)</strong></div>
                    <div class="data-row"><span>Hak Veto Kebijakan</span><strong>${s.vetoPowerActive ? 'AKTIF ✓' : 'Tidak Aktif'}</strong></div>
                    <div class="data-row"><span>Diskon Komisi Transaksi</span><strong style="color:var(--teal);">${s.feeDiscountPct}</strong></div>
                `;
                panel.append(card);
            });
        } catch(e) { flowText(panel, 'Galat', e.message); }
    }

    function openAccountPicker() {
        if (!latestSnapshot || !latestSnapshot.tradingAccounts) return;
        const panel = showFlow('Pilih Akun Transaksi');
        flowText(panel, 'Keterangan', 'Pilih akun yang digunakan untuk portofolio dan penempatan order. Kekayaan pribadi di kanan atas tetap terpisah dari dana klien (AUM).');
        latestSnapshot.tradingAccounts.forEach(acc => {
            const isSelected = currentAccount && currentAccount.id === acc.id;
            flowButton(panel, `${acc.name} (${acc.type})${isSelected ? ' [Aktif]' : ''}`, () => {
                currentAccount = { id: acc.id, name: acc.name, type: acc.type };
                showGameToast('info', 'Akun Aktif Beralih', `Sekarang mengelola ${acc.name} (${acc.type === 'CLIENT' ? 'Akun Klien' : 'Akun Pribadi'}).`);
                closeFlow();
                refreshSnapshot();
                if (currentTab === 'aset') loadAsetView();
            });
        });
    }

    function openReservedCashAllocationModal(accountId = currentAccount?.id, restore = null) {
        if (deferViewRead(openReservedCashAllocationModal, ...arguments)) return;
        refreshSnapshot();
        const account = latestSnapshot?.tradingAccounts?.find(a => a.id === accountId);
        const panel = showFlow('Rincian Dana Tertahan');
        flowText(panel, 'Dana Tertahan', 'Kas yang sedang dicadangkan untuk pesanan antrean saham, pemesanan IPO, atau alokasi reksa dana.');
        let reservedTotal = 'Rp 0';
        try {
            if (account) {
                const portRes = bridgeResult('getPortfolio', account.id);
                if (portRes && portRes.cash && portRes.cash.IDR) {
                    reservedTotal = portRes.cash.IDR.reserved || 'Rp 0';
                }
            }
        } catch(e) {
            reservedTotal = account?.type === 'PERSONAL' ? latestSnapshot?.personalAccount?.cash?.IDR?.reserved : 'Belum tersedia';
        }
        flowText(panel, 'Total Kas Tertahan (IDR)', reservedTotal);

        let hasAnyAllocation = false;

        // 1. Order Antrean Saham
        const orderCard = node('section', 'card portfolio-reserved-orders');
        orderCard.append(node('h2', 'card-title', 'Antrean order saham'));
        try {
            if (bridge.getOrders && account) {
                const orders = JSON.parse(bridge.getOrders(account.id, true));
                const reservedOrders = orders.filter(o => o.side === 'BUY' && ['OPEN', 'PARTIALLY_FILLED', 'PENDING_TRIGGER'].includes(o.status));
                if (reservedOrders.length > 0) {
                    hasAnyAllocation = true;
                    const columns = node('div', 'portfolio-queue-columns');
                    columns.setAttribute('aria-hidden', 'true');
                    ['Order', 'Harga / saham', 'Status'].forEach(label => columns.append(node('span', '', label)));
                    orderCard.append(columns);
                    reservedOrders.forEach(order => {
                        const row = node('button', 'portfolio-queue-row');
                        row.type = 'button';
                        row.dataset.activityKey = order.requestId;
                        row.dataset.state = order.status;
                        const name = node('span', 'portfolio-queue-name');
                        name.append(node('strong', '', order.instrumentId.split(':').pop()),
                            node('small', '', `Beli · ${order.remainingQuantity} saham`));
                        const price = order.type === 'LIMIT'
                            ? (order.limitPriceRaw == null ? 'Tidak tersedia' : formatMoney(order.limitPriceRaw, order.currency))
                            : '—';
                        const status = order.status === 'OPEN' ? 'Terbuka' : formatOrderStatus(order.status);
                        row.append(name, node('strong', '', price), node('span', 'portfolio-queue-status', status));
                        row.onclick = () => {
                            const position = {scroll:panel.closest('.flow-page').scrollTop, key:order.requestId, opener:flowOpener};
                            openStoredOrder(order, () => openReservedCashAllocationModal(accountId, position));
                        };
                        orderCard.append(row);
                    });
                } else {
                    orderCard.append(node('p', 'small muted', 'Tidak ada dana tertahan pada antrean order saham.'));
                }
            }
        } catch(e) {
            flowText(orderCard, 'Gagal memuat order', e.message);
        }
        panel.append(orderCard);

        // 2. Pemesanan IPO (Khusus Akun Pribadi)
        if (account?.type === 'PERSONAL') {
            const ipoCard = node('section', 'card');
            ipoCard.append(node('h2', 'card-title', '2. Pemesanan Saham IPO'));
            try {
                if (bridge.getMyIpoSubscriptions) {
                    const myIpos = JSON.parse(bridge.getMyIpoSubscriptions() || '[]');
                    const pendingIpos = myIpos.filter(sub => ['PENDING', 'ALLOTTED'].includes(sub.status) && sub.heldMoney && sub.heldMoney !== 'Rp 0' && sub.heldMoney !== 'Rp0');
                    if (pendingIpos.length > 0) {
                        hasAnyAllocation = true;
                        pendingIpos.forEach(sub => {
                            const row = node('div', 'data-row');
                            row.style.padding = '8px 0';
                            const labelDiv = node('div');
                            labelDiv.innerHTML = `<strong>IPO ${sub.ticker || sub.ipoId} (${sub.companyName || 'Penawaran'})</strong><br><small style="color:var(--text-secondary);">${sub.orderedLots} lot · Status: ${sub.statusLabel || sub.status}</small>`;
                            const valDiv = node('div');
                            valDiv.style.textAlign = 'right';
                            valDiv.innerHTML = `<strong>${sub.heldMoney}</strong><br>`;
                            const btn = node('button', 'btn-secondary', 'Lihat IPO');
                            btn.style.minHeight = '38px';
                            btn.style.padding = '4px 10px';
                            btn.style.fontSize = '0.75rem';
                            btn.onclick = () => openIpoCenter();
                            valDiv.append(btn);
                            row.append(labelDiv, valDiv);
                            ipoCard.append(row);
                        });
                    } else {
                        ipoCard.append(node('p', 'small muted', 'Tidak ada dana tertahan pada pemesanan IPO.'));
                    }
                }
            } catch(e) {
                flowText(ipoCard, 'Gagal memuat IPO', e.message);
            }
            panel.append(ipoCard);
        }

        // 3. Subscription Reksa Dana Tertahan (Khusus Akun Pribadi)
        if (account?.type === 'PERSONAL') {
            const fundCard = node('section', 'card');
            fundCard.append(node('h2', 'card-title', '3. Pesanan Reksa Dana (Menunggu Cutoff)'));
            try {
                if (bridge.getMutualFunds) {
                    const mfRes = JSON.parse(bridge.getMutualFunds() || '{}');
                    const allFunds = mfRes.funds || [];
                    const pendingFundOrders = [];
                    allFunds.forEach(f => {
                        (f.orders || []).forEach(o => {
                            if (o.accountId === account.id && o.side === 'SUBSCRIBE' && Number(o.reservedCash) > 0) {
                                pendingFundOrders.push({ fundName: f.name, fundId: f.id, ...o });
                            }
                        });
                    });
                    if (pendingFundOrders.length > 0) {
                        hasAnyAllocation = true;
                        pendingFundOrders.forEach(fo => {
                            const row = node('div', 'data-row');
                            row.style.padding = '8px 0';
                            const labelDiv = node('div');
                            labelDiv.innerHTML = `<strong>${fo.fundName}</strong><br><small style="color:var(--text-secondary);">Subscription · Menunggu Cutoff 16:00 WIB</small>`;
                            const valDiv = node('div');
                            valDiv.style.textAlign = 'right';
                            valDiv.innerHTML = `<strong>${formatMoney(fo.reservedCash)}</strong><br>`;
                            const btn = node('button', 'btn-secondary', 'Kelola');
                            btn.style.minHeight = '38px';
                            btn.style.padding = '4px 10px';
                            btn.style.fontSize = '0.75rem';
                            btn.onclick = () => openMyMutualFundsModal();
                            valDiv.append(btn);
                            row.append(labelDiv, valDiv);
                            fundCard.append(row);
                        });
                    } else {
                        fundCard.append(node('p', 'small muted', 'Tidak ada dana tertahan pada pemesanan reksa dana.'));
                    }
                }
            } catch(e) {
                flowText(fundCard, 'Gagal memuat reksa dana', e.message);
            }
            panel.append(fundCard);
        }

        if (!hasAnyAllocation && reservedTotal === 'Rp 0') {
            const zeroCard = node('div', 'empty-state');
            zeroCard.append(node('strong', '', 'Saldo Tertahan Rp 0'), node('p', '', 'Seluruh kas Anda berstatus tersedia dan bebas digunakan untuk bertransaksi.'));
            panel.prepend(zeroCard);
        }
        if (restore) {
            flowOpener = restore.opener;
            restoreTimelineScroll(panel.closest('.flow-page'),restore.scroll,restore.key);
        } else if (flowOpener?.id === 'home-reserved-cash-btn') {
            playUiEntrance(panel);
        }
    }

    document.getElementById('home-net-worth-btn')?.addEventListener('click', () => openConsolidatedWealthModal());
    document.getElementById('home-total-cash-btn')?.addEventListener('click', () => {
        const cash = latestSnapshot?.personalAccount?.cash?.IDR;
        const panel = showFlow('Kas IDR Total');
        flowText(panel, 'Kas tersedia', cash?.available || 'Belum tersedia');
        flowText(panel, 'Dana tertahan', cash?.reserved || 'Belum tersedia');
        flowText(panel, 'Total kas IDR', cash?.total || 'Belum tersedia');
    });
    document.getElementById('home-liabilities-btn')?.addEventListener('click', () => openLoansModal(true));
    const resCashBtn = document.getElementById('home-reserved-cash-btn');
    if (resCashBtn) {
        const openPersonalReservedCash = () => openReservedCashAllocationModal(latestSnapshot?.personalAccount?.id);
        resCashBtn.addEventListener('click', openPersonalReservedCash);
    }

    const achBtn = document.getElementById('btn-achievements');
    if (achBtn) achBtn.addEventListener('click', openAchievementsModal);
    const lvlChip = document.getElementById('header-level-chip');
    if (lvlChip) lvlChip.addEventListener('click', openAchievementsModal);
    const wealthChip = document.getElementById('header-wealth-chip');
    if (wealthChip) wealthChip.addEventListener('click', () => switchTab('aset'));
    document.getElementById('btn-profile')?.addEventListener('click', () => openPlayerProfileModal());
    document.getElementById('btn-market-research')?.addEventListener('click', () => switchTab('riset'));
    document.getElementById('btn-market-corporate')?.addEventListener('click', openCorporateActionModal);
    const accBtn = document.getElementById('context-account-btn');
    if (accBtn) accBtn.addEventListener('click', openAccountPicker);

    const misBtn = document.getElementById('btn-missions');
    if (misBtn) misBtn.addEventListener('click', openPeriodicMissionsModal);
    const leaBtn = document.getElementById('btn-league');
    if (leaBtn) leaBtn.addEventListener('click', openLeagueAndRivalModal);
    const bossBtn = document.getElementById('btn-market-boss');
    if (bossBtn) bossBtn.addEventListener('click', openMarketBossModal);
    const strkBtn = document.getElementById('btn-home-streak');
    if (strkBtn) strkBtn.addEventListener('click', openDailyStreakModal);
    const domBtn = document.getElementById('btn-home-dominance');
    if (domBtn) domBtn.addEventListener('click', openSectorDominanceModal);
    const insBtn = document.getElementById('btn-home-insurance');
    if (insBtn) insBtn.addEventListener('click', openPortfolioInsuranceModal);

    const claimSponsorBtn = document.getElementById('btn-claim-sponsor');
    const handleClaimSponsor = async event => {
        if (sponsorClaimPending) return;
        if (clockSyncBlocked && !clockSyncRunning) {
            showGameToast('info', 'Dana Hibah', 'Tunggu penyelarasan progres sebelum mengklaim hibah.');
            return;
        }
        const trigger = event.currentTarget;
        const requestedRun = latestSnapshot?.runId;
        const requestTab = currentTab;
        const requestLayer = flowPanel;
        const visibilityVersion = uiVisibilityVersion;
        const priorLabel = claimSponsorBtn?.textContent;
        const restoreTriggerFocus = document.activeElement === trigger;
        sponsorClaimPending = true;
        trigger.disabled = true;
        if (claimSponsorBtn) {
            claimSponsorBtn.textContent = 'Sedang mengklaim…';
            claimSponsorBtn.setAttribute('aria-busy', 'true');
        }
        try {
            await paintPendingState();
            if (clockSyncRunning) await clockSyncPromise;
            if (document.hidden || currentTab !== requestTab || flowPanel !== requestLayer
                    || visibilityVersion !== uiVisibilityVersion || clockSyncBlocked || snapshotIsPresentationOnly
                    || latestSnapshot?.runId !== requestedRun) return;
            const reqId = 'SPONSOR-' + Date.now();
            const res = JSON.parse(bridge.claimDailySponsor ? bridge.claimDailySponsor(JSON.stringify({requestId: reqId})) : '{"success":false,"message":"Fitur belum tersedia"}');
            if (res.alreadyClaimed && Number.isFinite(res.nextClaimAt)) {
                latestDailySponsor = { ...latestDailySponsor, alreadyClaimed: true, nextClaimAt: res.nextClaimAt };
            }
            if (res.success) {
                showGameToast('success', 'Hibah diklaim', res.message || `${latestDailySponsor?.grantAmountFormatted || 'Dana hibah'} masuk ke kas pribadi.`);
                refreshSnapshot();
                if (currentTab === 'beranda' && !flowPanel && !snapshotIsPresentationOnly
                        && latestSnapshot?.runId === requestedRun && latestSnapshot?.dailySponsor?.alreadyClaimed) {
                    playUiMotion(document.getElementById('home-net-worth'), [{ opacity: .65 }, { opacity: 1 }], 230);
                }
            } else {
                showGameToast('info', 'Dana Hibah', res.message || 'Belum dapat diklaim');
            }
        } catch(e) {
            showGameToast('info', 'Klaim Gagal', e.message);
        } finally {
            sponsorClaimPending = false;
            trigger.disabled = false;
            if (claimSponsorBtn) {
                claimSponsorBtn.removeAttribute('aria-busy');
                claimSponsorBtn.textContent = priorLabel;
            }
            updateSponsorCountdown();
            if (restoreTriggerFocus && !trigger.disabled && document.activeElement === document.body
                    && !document.hidden && currentTab === requestTab && flowPanel === requestLayer) {
                trigger.focus({ preventScroll: true });
            }
        }
    };
    if (claimSponsorBtn) claimSponsorBtn.addEventListener('click', handleClaimSponsor);
    document.getElementById('btn-sponsor-details')?.addEventListener('click', openDailySponsorModal);

    // Pintasan Bar Aksi Cepat Beranda (Referensi Visual 01 & 03)
    const qaBuy = document.getElementById('btn-qa-buy');
    if (qaBuy) qaBuy.addEventListener('click', () => { switchTab('pasar'); loadStocks(); });
    const qaPort = document.getElementById('btn-qa-portfolio');
    if (qaPort) qaPort.addEventListener('click', () => { switchTab('aset'); loadAsetView(); });
    const qaBiz = document.getElementById('btn-qa-business');
    if (qaBiz) qaBiz.addEventListener('click', () => { switchTab('firma'); loadFirmaView('usaha'); });
    const qaSponsor = document.getElementById('btn-qa-sponsor');
    if (qaSponsor) qaSponsor.addEventListener('click', handleClaimSponsor);
    const qaLoans = document.getElementById('btn-qa-loans');
    if (qaLoans) qaLoans.addEventListener('click', openLoansModal);

    const homeColBtn = document.getElementById('btn-home-collections');
    if (homeColBtn) homeColBtn.addEventListener('click', openCollectionsGalleryModal);

    const homeArchBtn = document.getElementById('btn-home-archetype');
    if (homeArchBtn) homeArchBtn.addEventListener('click', openInvestorArchetypeModal);
    const rdBtn = document.getElementById('btn-reksa-dana');
    if (rdBtn) rdBtn.addEventListener('click', openMutualFundsMarketModal);

    // Event Listeners Filter Kabar Pasar Hari Ini (T5)
    const newsFilterAll = document.getElementById('news-filter-all');
    const newsFilterGood = document.getElementById('news-filter-good');
    const newsFilterBad = document.getElementById('news-filter-bad');
    const btnSeeAllNews = document.getElementById('btn-see-all-news');
    if (newsFilterAll) newsFilterAll.onclick = () => {
        homeNewsFilter = 'all';
        [newsFilterAll, newsFilterGood, newsFilterBad].forEach(b => { b?.classList.remove('active'); b?.setAttribute('aria-pressed', String(b === newsFilterAll)); });
        newsFilterAll.classList.add('active');
        renderHomeNews();
    };
    if (newsFilterGood) newsFilterGood.onclick = () => {
        homeNewsFilter = 'good';
        [newsFilterAll, newsFilterGood, newsFilterBad].forEach(b => { b?.classList.remove('active'); b?.setAttribute('aria-pressed', String(b === newsFilterGood)); });
        newsFilterGood.classList.add('active');
        renderHomeNews();
    };
    if (newsFilterBad) newsFilterBad.onclick = () => {
        homeNewsFilter = 'bad';
        [newsFilterAll, newsFilterGood, newsFilterBad].forEach(b => { b?.classList.remove('active'); b?.setAttribute('aria-pressed', String(b === newsFilterBad)); });
        newsFilterBad.classList.add('active');
        renderHomeNews();
    };
    if (btnSeeAllNews) btnSeeAllNews.onclick = () => switchTab('riset');

    document.getElementById('btn-settings').addEventListener('click', () => {
        openPlayerProfileModal('KINERJA');
    });

    document.getElementById('btn-home-market').addEventListener('click', () => switchTab('pasar'));
    const bNav = document.querySelector('.bottom-nav');
    if (bNav) {
        const measureNav = () => {
            const h = bNav.getBoundingClientRect().height;
            if (h > 0) document.documentElement.style.setProperty('--nav-height', h + 'px');
        };
        measureNav();
        if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measureNav).observe(bNav);
        else window.addEventListener('resize', measureNav);
    }
    const scrollContainer = document.querySelector('.app-scroll');
    if (scrollContainer) {
        scrollContainer.addEventListener('scroll', onScrollActivity, { passive: true });
    }
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !orderModal.classList.contains('active') && flowPanel) { event.preventDefault(); closeFlow(); }
    });
    // Initial Load & Power Save preference restore
    try {
        if (localStorage.getItem('game_power_save') === 'true') {
            document.documentElement.classList.add('power-save');
        }
    } catch(e) {}
    clockSyncBlocked = !!bridge.beginClockSync;
    for (const id of ['home-net-worth', 'header-net-worth', 'home-total-cash', 'home-avail-cash', 'home-reserved-cash']) {
        const element = document.getElementById(id); if (element) element.textContent = '—';
    }
    // Cached data is read-only presentation until the domain publishes a fresh snapshot.
    try {
        const cached = safeJsonParse(localStorage.getItem('game_last_snapshot'));
        const snap = cached?.snapshot;
        if (cached?.format === 1 && typeof cached.runId === 'string' && cached.runId
                && cached.runId === snap?.runId && cached.gameMode === snap.gameMode && cached.rulesVersion === snap.rulesVersion
                && ['INTERNAL_MARKET', 'HISTORICAL_REPLAY'].includes(cached.gameMode) && cached.rulesVersion
                && Number.isFinite(cached.gameTimestamp) && cached.gameTimestamp > 0 && cached.gameTimestamp === snap.clock?.timestamp
                && Number.isFinite(cached.committedAt) && cached.committedAt > 0
                && cached.committedAt === snap.saveMetadata?.primaryLastModified && snap.saveMetadata.primaryExists
                && ['available','total','reserved'].every(key => typeof snap.personalAccount?.cash?.IDR?.[key] === 'string')
                && Array.isArray(snap.career?.missions) && !snap.recoveryRequired && !snap.financialWritesBlocked) {
            cachedPresentationProfile = cached.profile || null;
            refreshSnapshot(snap, true);
        } else localStorage.removeItem('game_last_snapshot');
    } catch(e) { try { localStorage.removeItem('game_last_snapshot'); } catch (unavailableCache) {} }
    if (bridge.beginClockSync) requestClockSync(!document.hidden).then(() => { loadHomeMarket(); }).catch(() => {});
    else { if (bridge.onAppLifecycleChanged) bridge.onAppLifecycleChanged(!document.hidden); refreshSnapshot(); loadHomeMarket(); checkAndShowAbsenceReport(); }
    try {
        const initTab = new URLSearchParams(window.location.search).get('tab') || window.location.hash.replace('#', '');
        if (initTab) switchTab(initTab);
        const urlParams = new URLSearchParams(window.location.search);
        const subtabParam = urlParams.get('subtab');
        if (subtabParam) {
            setPasarPortoSubtab(subtabParam === 'porto' || subtabParam === 'portofolio' ? 'porto' : 'pasar');
        }
        const dismissAbsence = urlParams.get('dismiss_absence');
        if (dismissAbsence && bridge.dismissAbsenceReport) {
            try { bridge.dismissAbsenceReport(); } catch(e) {}
        }
        const openProfileParam = urlParams.get('open_profile');
        if (openProfileParam) {
            setTimeout(() => openPlayerProfileModal(openProfileParam), 400);
        }
        const welcomeShown = localStorage.getItem('game_welcome_shown') || urlParams.get('no_welcome');
        if (!welcomeShown) {
            setTimeout(openWelcomeModal, 400);
        }
        const stockParam = urlParams.get('stock');
        if (stockParam && bridge.getInstruments) {
            setTimeout(() => {
                try {
                    const stocks = JSON.parse(bridge.getInstruments('', '', null, true));
                    const target = stocks.find(s => s.id === stockParam || s.ticker === stockParam);
                    if (target) {
                        openInstrumentDetail(target);
                        const fundTabParam = urlParams.get('fund_tab');
                        if (fundTabParam) {
                            setTimeout(() => {
                                const btn = document.querySelector(`button[data-tab-id="${fundTabParam}"]`);
                                if (btn) btn.click();
                            }, 300);
                        }
                    }
                } catch(e) {
                    console.error('Failed to open stock detail from param:', e);
                }
            }, 600);
        }
        const openFlowParam = urlParams.get('open_flow');
        if (openFlowParam === 'ipo') {
            setTimeout(openIpoCenter, 500);
        }
    } catch(e) {}

    window.clearNativeSaveFailure = () => {
        document.getElementById('native-save-warning')?.remove();
        document.getElementById('clock-error')?.remove();
    };

    window.showNativeSaveFailure = () => {
        if (document.getElementById('native-save-warning')) return;
        const warning = document.createElement('div');
        warning.id = 'native-save-warning';
        warning.setAttribute('role', 'alert');
        warning.className = 'mock-banner';
        warning.style.cssText = 'background:rgba(220,38,38,0.95); color:#FFF; padding:10px 14px; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; z-index:9999; font-size:0.82rem; border-radius:8px; margin:8px; box-shadow:0 4px 12px rgba(0,0,0,0.4);';

        const textSpan = document.createElement('span');
        textSpan.textContent = 'Penyimpanan progres tertunda. Salinan game tetap aman di memori sesi.';

        const retryBtn = document.createElement('button');
        retryBtn.className = 'btn-mini';
        retryBtn.textContent = 'Coba Simpan Sekarang';
        retryBtn.style.cssText = 'background:#FFF; color:#B91C1C; font-weight:700; border:none; padding:5px 12px; border-radius:6px; cursor:pointer; white-space:normal; flex-shrink:0;';
        retryBtn.onclick = () => {
            retryBtn.disabled = true;
            retryBtn.textContent = 'Menyimpan…';
            requestClockSync(true).then(() => {
                window.clearNativeSaveFailure?.();
                showGameToast('success', 'Tersimpan', 'Progres permainan berhasil disinkronkan dan disimpan.');
            }).catch(e => {
                retryBtn.disabled = false;
                retryBtn.textContent = 'Coba Lagi';
                showGameToast('info', 'Penyimpanan Tertunda', 'Penyimpanan belum berhasil: ' + (e.message || 'Coba sesaat lagi'));
            });
        };
        warning.append(textSpan, retryBtn);
        document.body.prepend(warning);
    };

    // Force-close resilience: autosave on backgrounding, swipe-away, or pagehide
    const autoSaveOnExit = () => {
        try {
            if (bridge && bridge.beginClockSync) { bridge.beginClockSync(false); return; }
            if (bridge && bridge.onAppLifecycleChanged) bridge.onAppLifecycleChanged(false);
            if (bridge && bridge.saveGame) bridge.saveGame();
        } catch(e) {}
    };
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            uiVisibilityVersion += 1;
            homeLevelPending = false;
            homeMotionNeedsBaseline = true;
            stopUiMotion();
            autoSaveOnExit();
        } else {
            if (bridge.beginClockSync) {
                requestClockSync(true).then(() => {
                    loadHomeMarket();
                    checkAndShowAbsenceReport();
                }).catch(() => {});
                return;
            }
            if (bridge && bridge.onAppLifecycleChanged) bridge.onAppLifecycleChanged(true);
            refreshSnapshot();
            checkAndShowAbsenceReport();
            if (['beranda', 'pasar'].includes(currentTab)) updateMarketQuotes();
            if (['aset'].includes(currentTab)) syncPortfolioLive();
        }
    });
    window.addEventListener('pagehide', autoSaveOnExit);
    window.addEventListener('beforeunload', autoSaveOnExit);
    setInterval(() => {
        if (document.hidden || nativeCalendarVisible) return;
        renderFlowingClock();
        updateSponsorCountdown();
        updateNewsEffects();
        updateMarginDeadline();
    }, 250);

    setInterval(() => {
        try {
            if (document.hidden || nativeCalendarVisible || clockSyncRunning) return;
            if (bridge.beginClockSync) {
                requestClockSync(true).then(() => {
                    document.getElementById('clock-error')?.remove();
                }).catch(cause => {
                    const error = document.getElementById('clock-error') || node('p');
                    error.id = 'clock-error'; error.setAttribute('role', 'alert');
                    error.textContent = 'Penyelarasan waktu bursa otomatis terhenti: ' + (cause.message || 'Status gagal') + '. Data terakhir tetap ditampilkan.';
                    if (!error.isConnected) document.querySelector('main')?.prepend(error);
                });
                return;
            }
            if (bridge && bridge.syncClock) {
                const tick = JSON.parse(bridge.syncClock());
                if (tick.success === false || tick.error) throw new Error(tick.error || tick.message || 'Proses hari perlu diperiksa.');
                document.getElementById('clock-error')?.remove();
                if (!isUserScrolling) {
                    refreshSnapshot();
                } else {
                    pendingSnapshot = true;
                }
            }
        } catch (cause) {
            const error = document.getElementById('clock-error') || node('p');
            error.id = 'clock-error'; error.setAttribute('role', 'alert');
            error.textContent = 'Pembaruan waktu belum terkonfirmasi. Data terakhir tetap ditampilkan. ' + cause.message;
            if (!error.isConnected) document.querySelector('main').prepend(error);
            refreshSnapshot();
        }
    }, 1000);

    window.__qaOrder = {
        showOrderReceipt,
        updateReceiptLive,
        showOrderReview,
        setActiveRequestId: id => { activeRequestId = id; }
    };
})();
