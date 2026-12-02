'use client';

import { useState, useEffect, useRef, useCallback } from 'react';

/**
 * Exam Mode Hook - Handles fullscreen, tab detection, violation tracking
 * Uses Page Visibility API, blur/focus detection, and fullscreen API
 */
export function useExamMode({
  enabled = false,
  batasPelanggaran = 3,
  onViolation,
  sesiId,
  ujianId,
}) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [supportsFullscreen, setSupportsFullscreen] = useState(false);
  const [violations, setViolationsState] = useState(0);
  const [showWarning, setShowWarning] = useState(false);
  const [warningMessage, setWarningMessage] = useState('');
  const [isSuspended, setIsSuspendedState] = useState(false);

  const violationRef = useRef(0);
  const isSuspendedRef = useRef(false);
  const enabledRef = useRef(enabled);
  const isActiveRef = useRef(true);
  const readyRef = useRef(false);
  const lastViolationAtRef = useRef(0);

  enabledRef.current = enabled;

  // Synchronous setters so refs never lag behind React state during rapid events or page loads
  const setViolations = useCallback((valOrUpdater) => {
    setViolationsState((prev) => {
      const next = typeof valOrUpdater === 'function' ? valOrUpdater(prev) : Number(valOrUpdater) || 0;
      violationRef.current = next;
      return next;
    });
  }, []);

  const setIsSuspended = useCallback((valOrUpdater) => {
    setIsSuspendedState((prev) => {
      const next = typeof valOrUpdater === 'function' ? valOrUpdater(prev) : !!valOrUpdater;
      isSuspendedRef.current = next;
      return next;
    });
  }, []);

  // Detect browser fullscreen capability & initial state synchronously on client
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const elem = document.documentElement;
    const supported = !!(
      elem.requestFullscreen ||
      elem.webkitRequestFullscreen ||
      elem.msRequestFullscreen
    );
    setSupportsFullscreen(supported);
    const currentFS = !!(
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.msFullscreenElement
    );
    setIsFullscreen(currentFS);
  }, []);

  // Enter fullscreen (returns true if fullscreen is active/entered, false if blocked by browser)
  const enterFullscreen = useCallback(async () => {
    if (typeof document === 'undefined') return false;
    const alreadyFS = !!(
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.msFullscreenElement
    );
    if (alreadyFS) {
      setIsFullscreen(true);
      return true;
    }

    try {
      const elem = document.documentElement;
      if (elem.requestFullscreen) {
        await elem.requestFullscreen();
      } else if (elem.webkitRequestFullscreen) {
        await elem.webkitRequestFullscreen();
      } else if (elem.msRequestFullscreen) {
        await elem.msRequestFullscreen();
      } else {
        return false;
      }
      const nowFS = !!(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.msFullscreenElement
      );
      setIsFullscreen(nowFS || true);
      return true;
    } catch (err) {
      console.warn('Fullscreen request failed:', err);
      setIsFullscreen(false);
      return false;
    }
  }, []);

  // Exit fullscreen
  const exitFullscreen = useCallback(() => {
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen();
      } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    } catch {}
    setIsFullscreen(false);
  }, []);

  // Record violation with 1.5s burst cooldown and authoritative server sync
  const recordViolation = useCallback(async (type, detail) => {
    if (!enabledRef.current || isSuspendedRef.current) return;
    if (violationRef.current >= batasPelanggaran) {
      setIsSuspended(true);
      setShowWarning(true);
      setWarningMessage('Ujian Ditangguhkan');
      return;
    }

    // Deduplicate burst events (e.g. blur + visibilitychange + fullscreenchange firing together)
    const now = Date.now();
    if (now - lastViolationAtRef.current < 1500) {
      return;
    }
    lastViolationAtRef.current = now;

    const optimisticCount = violationRef.current + 1;
    setViolations(optimisticCount);

    if (optimisticCount >= batasPelanggaran) {
      setIsSuspended(true);
      setShowWarning(true);
      setWarningMessage('Ujian Ditangguhkan');
    } else {
      setShowWarning(true);
      setWarningMessage(
        `Terdeteksi aktivitas meninggalkan halaman ujian. Silakan kembali ke ujian. (Peringatan ${optimisticCount}/${batasPelanggaran})`
      );
    }

    // Report to server & sync with authoritative database count
    if (onViolation) {
      try {
        const serverRes = await onViolation({
          sesi_id: sesiId,
          tipe_pelanggaran: type,
          detail,
          timestamp: new Date().toISOString(),
        });

        if (serverRes && typeof serverRes.jumlah_pelanggaran === 'number') {
          const authCount = serverRes.jumlah_pelanggaran;
          const authBatas = Number(serverRes.batas) || batasPelanggaran;
          setViolations(authCount);

          if (serverRes.ditangguhkan || serverRes.sesi_status === 'ditangguhkan' || authCount >= authBatas) {
            setIsSuspended(true);
            setShowWarning(true);
            setWarningMessage('Ujian Ditangguhkan');
          } else if (authCount === 0 && serverRes.sesi_status === 'berlangsung') {
            setIsSuspended(false);
            setShowWarning(false);
          } else {
            setIsSuspended(false);
            setShowWarning(true);
            setWarningMessage(
              `Terdeteksi aktivitas meninggalkan halaman ujian. Silakan kembali ke ujian. (Peringatan ${authCount}/${authBatas})`
            );
          }
        }
      } catch (_) {}
    }
  }, [batasPelanggaran, onViolation, sesiId, setIsSuspended, setViolations]);

  // Dismiss warning and return to fullscreen - strictly forbidden if suspended or limit reached
  const dismissWarning = useCallback(async () => {
    if (isSuspendedRef.current || violationRef.current >= batasPelanggaran || violations >= batasPelanggaran) {
      return;
    }
    setShowWarning(false);
    await enterFullscreen();
  }, [batasPelanggaran, violations, enterFullscreen]);

  // Keep latest recordViolation in a ref to avoid re-attaching listeners
  const recordViolationRef = useRef(recordViolation);
  recordViolationRef.current = recordViolation;

  useEffect(() => {
    const syncFS = () => {
      const fs = !!(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.msFullscreenElement
      );
      setIsFullscreen(fs);
      return fs;
    };

    if (!enabled || isSuspended) {
      readyRef.current = false;
      const handlePassiveFS = () => {
        syncFS();
      };
      document.addEventListener('fullscreenchange', handlePassiveFS);
      document.addEventListener('webkitfullscreenchange', handlePassiveFS);
      return () => {
        document.removeEventListener('fullscreenchange', handlePassiveFS);
        document.removeEventListener('webkitfullscreenchange', handlePassiveFS);
      };
    }

    // Allow 1 second for browser transition and fullscreen prompt to settle
    const graceTimer = setTimeout(() => {
      readyRef.current = true;
    }, 1000);

    const currentFS = syncFS();

    // === Page Visibility API ===
    const handleVisibilityChange = () => {
      if (!readyRef.current) return;
      if (document.hidden) {
        recordViolationRef.current('tab_switch', 'Siswa berpindah tab/window (Page Visibility API)');
      }
    };

    // === Blur/Focus Detection ===
    const handleBlur = () => {
      if (!readyRef.current) return;
      if (isActiveRef.current) {
        isActiveRef.current = false;
        recordViolationRef.current('window_blur', 'Window kehilangan fokus (blur detection)');
      }
    };

    const handleFocus = () => {
      isActiveRef.current = true;
    };

    // === Fullscreen Change Detection ===
    const handleFullscreenChange = () => {
      const isFS = syncFS();
      if (!readyRef.current) return;
      if (!isFS && enabledRef.current && !isSuspendedRef.current) {
        recordViolationRef.current('exit_fullscreen', 'Siswa keluar dari mode fullscreen');
      }
    };

    // === Prevent keyboard shortcuts ===
    const handleKeyDown = (e) => {
      if (
        e.key === 'F11' ||
        (e.ctrlKey && e.key === 'Tab') ||
        (e.altKey && e.key === 'Tab') ||
        (e.ctrlKey && e.key === 'w') ||
        (e.ctrlKey && e.key === 'n') ||
        (e.ctrlKey && e.key === 't') ||
        (e.altKey && e.key === 'F4')
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    // === Prevent right-click ===
    const handleContextMenu = (e) => {
      e.preventDefault();
    };

    // === Prevent copy/paste ===
    const handleCopy = (e) => {
      e.preventDefault();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('copy', handleCopy);
    document.addEventListener('cut', handleCopy);

    if (!currentFS) {
      enterFullscreen();
    }

    return () => {
      clearTimeout(graceTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('copy', handleCopy);
      document.removeEventListener('cut', handleCopy);
    };
  }, [enabled, isSuspended, enterFullscreen]);

  return {
    isFullscreen,
    supportsFullscreen,
    violations,
    showWarning,
    setShowWarning,
    warningMessage,
    isSuspended,
    enterFullscreen,
    exitFullscreen,
    dismissWarning,
    setViolations,
    setIsSuspended,
  };
}
