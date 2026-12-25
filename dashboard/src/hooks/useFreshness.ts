import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

export function useFreshness(dbId: string, onAutoRefresh: () => void) {
  const [hasNewData, setHasNewData] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const baselineRef = useRef<string | null>(null);

  useEffect(() => {
    baselineRef.current = null;
    setHasNewData(false);
    setLastUpdated(null);
  }, [dbId]);

  const checkNow = useCallback(async () => {
    if (!dbId || document.visibilityState === 'hidden') return;
    try {
      const info = await api.getFreshness(dbId);
      setLastUpdated(info.updated_at);
      if (baselineRef.current === null) {
        baselineRef.current = info.signature;
      } else if (info.signature !== baselineRef.current) {
        if (autoRefresh) {
          baselineRef.current = info.signature;
          setHasNewData(false);
          onAutoRefresh();
        } else {
          setHasNewData(true);
        }
      }
    } catch {
      // ignore transient poll failures
    }
  }, [dbId, autoRefresh, onAutoRefresh]);

  useEffect(() => {
    checkNow();
    const timer = window.setInterval(checkNow, 10_000);
    return () => window.clearInterval(timer);
  }, [checkNow]);

  const acknowledgeRefresh = useCallback(async () => {
    setHasNewData(false);
    try {
      const info = await api.getFreshness(dbId);
      baselineRef.current = info.signature;
      setLastUpdated(info.updated_at);
    } catch {
      baselineRef.current = null;
    }
  }, [dbId]);

  return {
    hasNewData,
    autoRefresh,
    setAutoRefresh,
    lastUpdated,
    acknowledgeRefresh,
  };
}
