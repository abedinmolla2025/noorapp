import { useCallback, useEffect, useRef, useState } from "react";
import { useAppSettings } from "@/context/AppSettingsContext";
import {
  cacheLocation,
  clearLocationRequestDenied,
  getCachedLocation,
  isLocationRequestCoolingDown,
  markLocationRequestDenied,
  requestBrowserLocation,
  type CachedLocation,
} from "@/lib/location";

interface PrayerTimings { Fajr: string; Sunrise: string; Dhuhr: string; Asr: string; Maghrib: string; Isha: string; }
type LocationData = CachedLocation;
interface HijriDate { day: string; month: { en: string; ar: string }; year: string; }
interface UsePrayerTimesReturn {
  prayerTimes: PrayerTimings | null;
  location: LocationData | null;
  hijriDate: HijriDate | null;
  isLoading: boolean;
  error: string | null;
  locationApproximate: boolean;
  retry: () => void;
  requestLocation: () => Promise<boolean>;
}

// Fetch timeouts (M-08): without them a fetch that never settles leaves
// isLoading true forever and the /prayer-times page spins indefinitely.
const IP_LOCATION_TIMEOUT_MS = 8000;
const GEOCODING_TIMEOUT_MS = 8000;
const PRAYER_TIMES_TIMEOUT_MS = 10000;

// Default location used only when IP location lookup fails or times out.
// Real AlAdhan times are still fetched for these coordinates — prayer times
// are never invented. Flagged via locationApproximate so the UI can say so.
const DEFAULT_LOCATION: LocationData = {
  city: "Krishnanagar",
  country: "India",
  latitude: 23.4057,
  longitude: 88.4907,
};

export const usePrayerTimes = (): UsePrayerTimesReturn => {
  const [prayerTimes, setPrayerTimes] = useState<PrayerTimings | null>(null);
  const [location, setLocation] = useState<LocationData | null>(() => getCachedLocation());
  const [hijriDate, setHijriDate] = useState<HijriDate | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [locationApproximate, setLocationApproximate] = useState(false);
  const { calculationMethod, prayerOffsets } = useAppSettings();
  const loadRunId = useRef(0);

  const getMethodId = (method: string) => ({ karachi: 1, isna: 2, mwl: 3, makkah: 4, egypt: 5 }[method as keyof Record<string, number>] ?? 2);
  const applyOffset = (time: string, offsetMinutes: number) => {
    const [h, m] = time.split(":").map(Number);
    const total = ((h * 60 + m + offsetMinutes) % 1440 + 1440) % 1440;
    return `${Math.floor(total / 60).toString().padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`;
  };

  const fetchPrayerTimes = useCallback(async (latitude: number, longitude: number) => {
    const today = new Date();
    const dateStr = `${today.getDate().toString().padStart(2, "0")}-${(today.getMonth() + 1).toString().padStart(2, "0")}-${today.getFullYear()}`;
    const response = await fetch(`https://api.aladhan.com/v1/timings/${dateStr}?latitude=${latitude}&longitude=${longitude}&method=${getMethodId(calculationMethod)}`, {
      signal: AbortSignal.timeout(PRAYER_TIMES_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("Failed to fetch prayer times");
    const data = await response.json();
    if (data.code !== 200 || !data.data) throw new Error("Invalid prayer times response");
    const raw = data.data.timings;
    setPrayerTimes({
      Fajr: applyOffset(raw.Fajr.split(" ")[0], prayerOffsets.Fajr),
      Sunrise: raw.Sunrise.split(" ")[0],
      Dhuhr: applyOffset(raw.Dhuhr.split(" ")[0], prayerOffsets.Dhuhr),
      Asr: applyOffset(raw.Asr.split(" ")[0], prayerOffsets.Asr),
      Maghrib: applyOffset(raw.Maghrib.split(" ")[0], prayerOffsets.Maghrib),
      Isha: applyOffset(raw.Isha.split(" ")[0], prayerOffsets.Isha),
    });
    if (data.data.date?.hijri) setHijriDate({ day: data.data.date.hijri.day, month: data.data.date.hijri.month, year: data.data.date.hijri.year });
  }, [calculationMethod, prayerOffsets]);

  const applyCoordinates = useCallback(async (latitude: number, longitude: number, fallback: LocationData, cache = true) => {
    let resolved = fallback;
    try {
      const response = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}&accept-language=en`, {
        signal: AbortSignal.timeout(GEOCODING_TIMEOUT_MS),
      });
      const data = await response.json();
      resolved = {
        city: data.address?.city || data.address?.town || data.address?.village || data.address?.county || data.address?.state_district || fallback.city,
        country: data.address?.country || fallback.country,
        latitude,
        longitude,
      };
    } catch {
      resolved = { ...fallback, latitude, longitude };
    }
    if (cache) cacheLocation(resolved);
    setLocation(resolved);
    await fetchPrayerTimes(latitude, longitude);
    setError(null);
  }, [fetchPrayerTimes]);

  const requestLocation = useCallback(async () => {
    if (isLocationRequestCoolingDown()) return false;
    try {
      const position = await requestBrowserLocation();
      clearLocationRequestDenied();
      setLocationApproximate(false);
      await applyCoordinates(position.coords.latitude, position.coords.longitude, { city: "Unknown", country: "", latitude: position.coords.latitude, longitude: position.coords.longitude });
      setIsLoading(false);
      return true;
    } catch (err) {
      markLocationRequestDenied();
      console.warn("Explicit geolocation request failed:", err);
      setError("Location unavailable");
      setIsLoading(false);
      return false;
    }
  }, [applyCoordinates]);

  const load = useCallback(async () => {
    const runId = ++loadRunId.current;
    const isCurrent = () => loadRunId.current === runId;
    setIsLoading(true);
    setError(null);
    setLocationApproximate(false);
    setPrayerTimes(null);
    setHijriDate(null);
    try {
      const cached = getCachedLocation();
      if (cached) {
        setLocation(cached);
        await fetchPrayerTimes(cached.latitude, cached.longitude);
      } else {
        let ipCoords: { latitude: number; longitude: number; city: string; country: string } | null = null;
        try {
          const response = await fetch("https://ipapi.co/json/", {
            signal: AbortSignal.timeout(IP_LOCATION_TIMEOUT_MS),
          });
          if (!response.ok) throw new Error(`IP location lookup failed with status ${response.status}`);
          const data = await response.json();
          if (!data.latitude || !data.longitude) throw new Error("Invalid IP location data");
          ipCoords = { latitude: data.latitude, longitude: data.longitude, city: data.city || "Unknown", country: data.country_name || "" };
        } catch (err) {
          // Non-fatal: fall back to the default location below and still
          // fetch real AlAdhan times for it (never invent prayer data).
          console.warn("IP location lookup failed, using default location:", err);
        }
        if (!isCurrent()) return;
        if (ipCoords) {
          await applyCoordinates(ipCoords.latitude, ipCoords.longitude, { city: ipCoords.city, country: ipCoords.country, latitude: ipCoords.latitude, longitude: ipCoords.longitude });
        } else {
          setLocationApproximate(true);
          // Do not cache the fallback: the next load should retry IP lookup.
          await applyCoordinates(DEFAULT_LOCATION.latitude, DEFAULT_LOCATION.longitude, DEFAULT_LOCATION, false);
        }
      }
    } catch (err) {
      console.error("Failed to load prayer times:", err);
      if (isCurrent()) setError("Prayer times could not be loaded");
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  }, [applyCoordinates, fetchPrayerTimes]);

  const retry = useCallback(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void load();
  }, [load]);

  return { prayerTimes, location, hijriDate, isLoading, error, locationApproximate, retry, requestLocation };
};
