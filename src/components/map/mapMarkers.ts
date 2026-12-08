import React from 'react';
import { Map as MapLibreMap, Marker } from 'maplibre-gl';
import { LatLng, UserLocation, VenueCategoryGroup, VenuePlace } from '../../types';
import {
  IndexedRoute,
  calculateHaversineDistance,
  getPointAtRouteDistance,
  getShortestAngleDiff,
} from '../../services/turfMathService';

export interface MarkerRefs {
  userMarker: Marker | null;
  destMarker: Marker | null;
}

export type MarkerFrameCallback = (pos: LatLng, routeDistMeters: number | null) => void;

interface UserMarkerAnimationState {
  rafId: number | null;
  mode: 'route' | 'coords';
  routeKey: string | null;
  indexedRoute: IndexedRoute | null;
  // Route-distance interpolation state (meters)
  startDist: number;
  currentDist: number;
  targetDist: number;
  lastRawDist: number | null;
  // Coordinate fallback interpolation state
  startLng: number;
  startLat: number;
  currentLng: number;
  currentLat: number;
  targetLng: number;
  targetLat: number;
  // Timing & pacing
  startTime: number;
  duration: number;
  smoothedCadenceMs: number;
  speed: number;
  lastUpdateTimestamp: number;
  lastRenderTime: number;
  lastFrameCallbackTime: number;
  lastRouteSplitDist: number;
  onFrame: MarkerFrameCallback | null;
  // Unwrapped heading angle (degrees clockwise from True North)
  unwrappedHeading: number | null;
}

const markerAnimState: UserMarkerAnimationState = {
  rafId: null,
  mode: 'coords',
  routeKey: null,
  indexedRoute: null,
  startDist: 0,
  currentDist: 0,
  targetDist: 0,
  lastRawDist: null,
  startLng: 0,
  startLat: 0,
  currentLng: 0,
  currentLat: 0,
  targetLng: 0,
  targetLat: 0,
  startTime: 0,
  duration: 1000,
  smoothedCadenceMs: 950,
  speed: 0,
  lastUpdateTimestamp: 0,
  lastRenderTime: 0,
  lastFrameCallbackTime: 0,
  lastRouteSplitDist: -1,
  onFrame: null,
  unwrappedHeading: null,
};

/**
 * Returns the current live visual coordinates and route distance of the user dot.
 */
export function getVisualMarkerState(): {
  pos: LatLng | null;
  routeDistMeters: number | null;
} {
  if (markerAnimState.currentLat === 0 && markerAnimState.currentLng === 0) {
    return { pos: null, routeDistMeters: null };
  }
  return {
    pos: [markerAnimState.currentLat, markerAnimState.currentLng],
    routeDistMeters: markerAnimState.mode === 'route' ? markerAnimState.currentDist : null,
  };
}

export function getMarkerGlideDuration(): number {
  return Math.min(Math.max(Math.round(markerAnimState.smoothedCadenceMs * 1.05), 550), 1400);
}

/**
 * Keeps the directional blue heading cone orbiting accurately around the center dot
 * in true map-relative orientation (`heading - map.getBearing()`), preventing wraparound flips.
 */
export function syncUserMarkerHeadingRotation(
  map: MapLibreMap,
  userMarkerRef: React.MutableRefObject<Marker | null>,
  targetHeading?: number | null
) {
  const marker = userMarkerRef.current;
  if (!marker) return;

  const el = marker.getElement();
  const coneWrapper = el.querySelector('.heading-cone-wrapper') as HTMLElement | null;
  if (!coneWrapper) return;

  if (typeof targetHeading === 'number' && !isNaN(targetHeading)) {
    if (markerAnimState.unwrappedHeading === null) {
      markerAnimState.unwrappedHeading = targetHeading;
    } else {
      const diff = getShortestAngleDiff(
        ((markerAnimState.unwrappedHeading % 360) + 360) % 360,
        targetHeading
      );
      markerAnimState.unwrappedHeading += diff;
    }

    const screenAngle = markerAnimState.unwrappedHeading - map.getBearing();
    coneWrapper.style.opacity = '1';
    coneWrapper.style.transform = `rotate(${screenAngle}deg)`;
  } else {
    coneWrapper.style.opacity = '0';
  }
}

/**
 * Creates or updates the User Location GPS marker with accuracy pulse & rotating heading arrow.
 * In navigation mode, interpolates smoothly at 60 FPS *along the Turf IndexedRoute polyline*
 * and invokes `onFrame` on each visual step so passed-route paling never advances ahead of the dot.
 */
export function updateUserLocationMarker(
  map: MapLibreMap,
  userMarkerRef: React.MutableRefObject<Marker | null>,
  userLocation: UserLocation | null,
  activeNavLocation: LatLng | null,
  isNavigating: boolean,
  targetHeading?: number | null,
  speedKmh?: number,
  indexedRoute?: IndexedRoute | null,
  targetRouteDistMeters?: number | null,
  onFrame?: MarkerFrameCallback
) {
  const activeLoc: LatLng | null =
    isNavigating && activeNavLocation
      ? activeNavLocation
      : userLocation
      ? [userLocation.lat, userLocation.lng]
      : null;

  if (!activeLoc) {
    if (markerAnimState.rafId) {
      cancelAnimationFrame(markerAnimState.rafId);
      markerAnimState.rafId = null;
    }
    markerAnimState.lastUpdateTimestamp = 0;
    markerAnimState.routeKey = null;
    markerAnimState.indexedRoute = null;
    markerAnimState.unwrappedHeading = null;
    if (userMarkerRef.current) {
      userMarkerRef.current.remove();
      userMarkerRef.current = null;
    }
    return;
  }

  const heading =
    isNavigating && targetHeading !== null && targetHeading !== undefined
      ? targetHeading
      : userLocation?.heading;

  const currentSpeed = typeof speedKmh === 'number' ? speedKmh : userLocation?.speed || 0;
  markerAnimState.speed = currentSpeed;
  markerAnimState.onFrame = onFrame || null;
  markerAnimState.indexedRoute = indexedRoute || null;

  if (!userMarkerRef.current) {
    const el = document.createElement('div');
    el.className = 'user-location-marker relative flex items-center justify-center pointer-events-none';
    el.style.width = '36px';
    el.style.height = '36px';

    const pulseClass = isNavigating
      ? 'accuracy-pulse absolute inset-0 rounded-full bg-sky-400/15 border border-sky-400/25'
      : 'accuracy-pulse absolute inset-0 rounded-full bg-sky-500/25 animate-ping';

    el.innerHTML = `
      <div class="${pulseClass}"></div>
      <div class="heading-cone-wrapper absolute inset-0 flex items-start justify-center pointer-events-none opacity-0 transition-opacity duration-200" style="transform-origin: center center;">
        <div class="w-0 h-0 -mt-1.5 border-l-[6px] border-l-transparent border-r-[6px] border-r-transparent border-b-[10px] border-b-sky-400 drop-shadow-[0_0_4px_rgba(56,189,248,0.85)]"></div>
      </div>
      <div class="center-dot w-4 h-4 rounded-full bg-sky-400 border-2 border-white shadow-[0_0_12px_rgba(56,189,248,0.9)] relative z-10"></div>
    `;

    const initPos: LatLng =
      isNavigating && indexedRoute && targetRouteDistMeters !== null && targetRouteDistMeters !== undefined
        ? getPointAtRouteDistance(indexedRoute, targetRouteDistMeters)
        : activeLoc;

    const marker = new Marker({ element: el, anchor: 'center' })
      .setLngLat([initPos[1], initPos[0]])
      .addTo(map);

    userMarkerRef.current = marker;
    markerAnimState.startLng = initPos[1];
    markerAnimState.startLat = initPos[0];
    markerAnimState.currentLng = initPos[1];
    markerAnimState.currentLat = initPos[0];
    markerAnimState.targetLng = initPos[1];
    markerAnimState.targetLat = initPos[0];
    markerAnimState.routeKey = indexedRoute?.key ?? null;

    if (indexedRoute && targetRouteDistMeters !== null && targetRouteDistMeters !== undefined) {
      markerAnimState.mode = 'route';
      markerAnimState.startDist = targetRouteDistMeters;
      markerAnimState.currentDist = targetRouteDistMeters;
      markerAnimState.targetDist = targetRouteDistMeters;
    } else {
      markerAnimState.mode = 'coords';
    }

    syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
    return;
  }

  const marker = userMarkerRef.current;

    const pulseEl = marker.getElement().querySelector('.accuracy-pulse');
    if (pulseEl) {
      if (isNavigating) {
        pulseEl.classList.remove('animate-ping', 'bg-sky-500/25');
        pulseEl.classList.add('bg-sky-400/15', 'border', 'border-sky-400/25');
      } else {
        pulseEl.classList.add('animate-ping', 'bg-sky-500/25');
        pulseEl.classList.remove('bg-sky-400/15', 'border', 'border-sky-400/25');
      }
    }

  if (!isNavigating) {
    // Idle mode: immediate update
    if (markerAnimState.rafId) {
      cancelAnimationFrame(markerAnimState.rafId);
      markerAnimState.rafId = null;
    }
    marker.setLngLat([activeLoc[1], activeLoc[0]]);
    markerAnimState.currentLng = activeLoc[1];
    markerAnimState.currentLat = activeLoc[0];
    markerAnimState.targetLng = activeLoc[1];
    markerAnimState.targetLat = activeLoc[0];
    markerAnimState.lastUpdateTimestamp = 0;
    markerAnimState.lastRouteSplitDist = -1;
    markerAnimState.lastRawDist = null;
    markerAnimState.routeKey = null;
    markerAnimState.mode = 'coords';
    syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
    return;
  }

  const now = performance.now();
  const useRouteInterpolation =
    Boolean(indexedRoute) &&
    targetRouteDistMeters !== null &&
    targetRouteDistMeters !== undefined;

  if (useRouteInterpolation && indexedRoute && targetRouteDistMeters !== null && targetRouteDistMeters !== undefined) {
    const isNewRoute = markerAnimState.routeKey !== indexedRoute.key;
    const wasCoordsMode = markerAnimState.mode !== 'route';

    if (isNewRoute) {
      // Reroute or navigation start: reset route tracking smoothly
      if (markerAnimState.rafId) {
        cancelAnimationFrame(markerAnimState.rafId);
        markerAnimState.rafId = null;
      }
      markerAnimState.routeKey = indexedRoute.key;
      markerAnimState.mode = 'route';

      const pt = getPointAtRouteDistance(indexedRoute, targetRouteDistMeters);
      markerAnimState.startDist = targetRouteDistMeters;
      markerAnimState.currentDist = targetRouteDistMeters;
      markerAnimState.targetDist = targetRouteDistMeters;
      markerAnimState.lastRawDist = targetRouteDistMeters;
      markerAnimState.currentLat = pt[0];
      markerAnimState.currentLng = pt[1];
      markerAnimState.lastRouteSplitDist = targetRouteDistMeters;
      markerAnimState.lastFrameCallbackTime = now;
      marker.setLngLat([pt[1], pt[0]]);
      markerAnimState.onFrame?.(pt, targetRouteDistMeters);
      markerAnimState.lastUpdateTimestamp = now;
    } else {
      markerAnimState.mode = 'route';
      const curDist = wasCoordsMode ? targetRouteDistMeters : markerAnimState.currentDist;

      // Ignore redundant React re-renders when raw route distance hasn't changed,
      // so unrelated prop updates never interrupt or restart an active smooth glide
      if (
        !wasCoordsMode &&
        markerAnimState.lastRawDist !== null &&
        Math.abs(targetRouteDistMeters - markerAnimState.lastRawDist) < 0.05
      ) {
        syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
        return;
      }

      const prevRawDist = markerAnimState.lastRawDist;
      markerAnimState.lastRawDist = targetRouteDistMeters;

      const rawDeltaMs =
        markerAnimState.lastUpdateTimestamp > 0 ? now - markerAnimState.lastUpdateTimestamp : 950;
      markerAnimState.lastUpdateTimestamp = now;
      if (rawDeltaMs >= 180 && rawDeltaMs <= 3000) {
        const clamped = Math.min(Math.max(rawDeltaMs, 350), 1500);
        markerAnimState.smoothedCadenceMs = 0.35 * clamped + 0.65 * markerAnimState.smoothedCadenceMs;
      }

      // Compute reliable along-route speed (m/s) from sensor speed or delta between raw GPS fixes
      const sensorSpeedMps = currentSpeed > 0 ? currentSpeed / 3.6 : 0;
      const deltaRawMeters =
        prevRawDist !== null && targetRouteDistMeters > prevRawDist ? targetRouteDistMeters - prevRawDist : 0;
      const impliedSpeedMps =
        rawDeltaMs >= 180 && rawDeltaMs <= 2500 ? deltaRawMeters / (rawDeltaMs / 1000) : 0;
      const effectiveSpeedMps = Math.min(Math.max(sensorSpeedMps, impliedSpeedMps), 45);

      // Large discontinuity (>600m) or initial switch onto route: snap cleanly
      if (wasCoordsMode || Math.abs(targetRouteDistMeters - curDist) > 600) {
        if (markerAnimState.rafId) {
          cancelAnimationFrame(markerAnimState.rafId);
          markerAnimState.rafId = null;
        }
        const pt = getPointAtRouteDistance(indexedRoute, targetRouteDistMeters);
        markerAnimState.startDist = targetRouteDistMeters;
        markerAnimState.currentDist = targetRouteDistMeters;
        markerAnimState.targetDist = targetRouteDistMeters;
        markerAnimState.currentLat = pt[0];
        markerAnimState.currentLng = pt[1];
        marker.setLngLat([pt[1], pt[0]]);
        markerAnimState.onFrame?.(pt, targetRouteDistMeters);
        syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
        return;
      }

      // Continuous Phase-Locked Constant-Velocity Horizon:
      // Glides linearly over `horizonSec = cadence * 1.15` (longer than 1 GPS interval so the dot NEVER stops
      // waiting for the next packet), targeting `rawDist + v * (latencyCompensation + horizonSec)`.
      // Next GPS packet naturally lands right around `curDist`, seamlessly continuing at constant speed!
      const horizonMs = Math.min(Math.max(markerAnimState.smoothedCadenceMs * 1.15, 600), 1650);
      const horizonSec = horizonMs / 1000;
      const isMoving = effectiveSpeedMps >= 1.1; // ~4 km/h
      const latencyCompSec = isMoving ? 0.42 : 0;

      const desiredGoalDist = isMoving
        ? Math.min(
            indexedRoute.totalMeters,
            targetRouteDistMeters + effectiveSpeedMps * (latencyCompSec + horizonSec)
          )
        : targetRouteDistMeters;

      let finalTargetDist: number;
      if (targetRouteDistMeters < curDist - 14) {
        // Real large backward correction (>14m)
        finalTargetDist = desiredGoalDist;
      } else if (isMoving) {
        // Never allow target to go behind curDist while moving smoothly; keep gentle minimum forward motion
        finalTargetDist = Math.min(
          indexedRoute.totalMeters,
          Math.max(desiredGoalDist, curDist + effectiveSpeedMps * 0.35 * horizonSec)
        );
      } else {
        // Stationary: suppress tiny backward GPS wobble (<14m) and settle calmly
        finalTargetDist = targetRouteDistMeters < curDist ? curDist : desiredGoalDist;
      }

      const deltaMeters = Math.abs(finalTargetDist - curDist);

      if (deltaMeters < 0.05) {
        if (markerAnimState.rafId) {
          cancelAnimationFrame(markerAnimState.rafId);
          markerAnimState.rafId = null;
        }
        const pt = getPointAtRouteDistance(indexedRoute, curDist);
        markerAnimState.currentDist = curDist;
        markerAnimState.targetDist = curDist;
        markerAnimState.currentLat = pt[0];
        markerAnimState.currentLng = pt[1];
        marker.setLngLat([pt[1], pt[0]]);
        markerAnimState.onFrame?.(pt, curDist);
        syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
        return;
      }

      if (markerAnimState.rafId) {
        cancelAnimationFrame(markerAnimState.rafId);
      }

      markerAnimState.startDist = curDist;
      markerAnimState.targetDist = finalTargetDist;
      markerAnimState.startTime = now;
      markerAnimState.duration = horizonMs;

      const animateRouteGlide = (frameTime: number) => {
        const activeIdxRoute = markerAnimState.indexedRoute;
        if (!activeIdxRoute) {
          markerAnimState.rafId = null;
          return;
        }

        const elapsed = frameTime - markerAnimState.startTime;
        const progress = elapsed / markerAnimState.duration;
        const distSpan = markerAnimState.targetDist - markerAnimState.startDist;
        let nextDist: number;
        let shouldContinue = false;

        if (progress < 1) {
          // Pure constant-velocity linear interpolation: zero surge, zero braking between GPS updates
          nextDist = markerAnimState.startDist + distSpan * Math.max(0, progress);
          shouldContinue = true;
        } else {
          nextDist = markerAnimState.targetDist;
          shouldContinue = false;
        }

        // Cap DOM marker updates to 60Hz on 120Hz ProMotion displays (cuts DOM commits by 50%)
        if (shouldContinue && frameTime - markerAnimState.lastRenderTime < 15.5) {
          markerAnimState.rafId = requestAnimationFrame(animateRouteGlide);
          return;
        }
        markerAnimState.lastRenderTime = frameTime;

        const pt = getPointAtRouteDistance(activeIdxRoute, nextDist);
        markerAnimState.currentDist = nextDist;
        markerAnimState.currentLat = pt[0];
        markerAnimState.currentLng = pt[1];
        marker.setLngLat([pt[1], pt[0]]);

        // Synchronize passed-route paling directly under the dot, gated to >=220ms AND >=4m movement
        // so MapLibre's GeoJSON Web Worker isn't thrashed 30 times per second.
        const splitDistDelta = Math.abs(nextDist - markerAnimState.lastRouteSplitDist);
        if (
          (!shouldContinue && splitDistDelta >= 0.25) ||
          (frameTime - markerAnimState.lastFrameCallbackTime >= 220 && splitDistDelta >= 4.0)
        ) {
          markerAnimState.lastFrameCallbackTime = frameTime;
          markerAnimState.lastRouteSplitDist = nextDist;
          markerAnimState.onFrame?.(pt, nextDist);
        }

        if (shouldContinue) {
          markerAnimState.rafId = requestAnimationFrame(animateRouteGlide);
        } else {
          markerAnimState.rafId = null;
        }
      };

      markerAnimState.rafId = requestAnimationFrame(animateRouteGlide);
    }
  } else {
    // Off-route or unindexed coordinate fallback: 60 FPS continuous linear coordinate glide
    markerAnimState.mode = 'coords';
    markerAnimState.lastRawDist = null;
    const targetLng = activeLoc[1];
    const targetLat = activeLoc[0];

    // Ignore duplicate target calls
    const targetShiftMeters = calculateHaversineDistance(
      [markerAnimState.targetLat, markerAnimState.targetLng],
      activeLoc
    );
    if (markerAnimState.rafId && targetShiftMeters < 0.1) {
      syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
      return;
    }

    const curLngLat = marker.getLngLat();
    const currentLng = curLngLat.lng;
    const currentLat = curLngLat.lat;
    const moveMeters = calculateHaversineDistance([currentLat, currentLng], activeLoc);

    const rawDeltaMs =
      markerAnimState.lastUpdateTimestamp > 0 ? now - markerAnimState.lastUpdateTimestamp : 950;
    markerAnimState.lastUpdateTimestamp = now;
    if (rawDeltaMs >= 180 && rawDeltaMs <= 3000) {
      const clamped = Math.min(Math.max(rawDeltaMs, 350), 1500);
      markerAnimState.smoothedCadenceMs = 0.35 * clamped + 0.65 * markerAnimState.smoothedCadenceMs;
    }

    if (moveMeters > 600) {
      if (markerAnimState.rafId) {
        cancelAnimationFrame(markerAnimState.rafId);
        markerAnimState.rafId = null;
      }
      marker.setLngLat([targetLng, targetLat]);
      markerAnimState.startLng = targetLng;
      markerAnimState.startLat = targetLat;
      markerAnimState.currentLng = targetLng;
      markerAnimState.currentLat = targetLat;
      markerAnimState.targetLng = targetLng;
      markerAnimState.targetLat = targetLat;
    } else if (moveMeters < 0.1) {
      if (markerAnimState.rafId) {
        cancelAnimationFrame(markerAnimState.rafId);
        markerAnimState.rafId = null;
      }
      marker.setLngLat([targetLng, targetLat]);
      markerAnimState.currentLng = targetLng;
      markerAnimState.currentLat = targetLat;
      markerAnimState.targetLng = targetLng;
      markerAnimState.targetLat = targetLat;
    } else {
      if (markerAnimState.rafId) {
        cancelAnimationFrame(markerAnimState.rafId);
      }

      markerAnimState.startLng = currentLng;
      markerAnimState.startLat = currentLat;
      markerAnimState.targetLng = targetLng;
      markerAnimState.targetLat = targetLat;
      markerAnimState.startTime = now;
      markerAnimState.duration = Math.min(Math.max(markerAnimState.smoothedCadenceMs * 1.05, 550), 1400);

      const animateCoordGlide = (frameTime: number) => {
        const elapsed = frameTime - markerAnimState.startTime;
        const progress = elapsed / markerAnimState.duration;
        let nextLng: number;
        let nextLat: number;
        let shouldContinue = false;

        if (progress <= 1) {
          nextLng =
            markerAnimState.startLng + (markerAnimState.targetLng - markerAnimState.startLng) * progress;
          nextLat =
            markerAnimState.startLat + (markerAnimState.targetLat - markerAnimState.startLat) * progress;
          shouldContinue = true;
        } else if (markerAnimState.speed >= 4) {
          const extra = Math.min(progress - 1, 0.25);
          const dampedExtra = extra * Math.exp(-extra * 4);
          nextLng =
            markerAnimState.targetLng + (markerAnimState.targetLng - markerAnimState.startLng) * dampedExtra;
          nextLat =
            markerAnimState.targetLat + (markerAnimState.targetLat - markerAnimState.startLat) * dampedExtra;
          shouldContinue = extra < 0.25;
        } else {
          nextLng = markerAnimState.targetLng;
          nextLat = markerAnimState.targetLat;
          shouldContinue = false;
        }

        if (shouldContinue && frameTime - markerAnimState.lastRenderTime < 15.5) {
          markerAnimState.rafId = requestAnimationFrame(animateCoordGlide);
          return;
        }
        markerAnimState.lastRenderTime = frameTime;

        markerAnimState.currentLng = nextLng;
        markerAnimState.currentLat = nextLat;
        marker.setLngLat([nextLng, nextLat]);

        if (shouldContinue) {
          markerAnimState.rafId = requestAnimationFrame(animateCoordGlide);
        } else {
          markerAnimState.rafId = null;
        }
      };

      markerAnimState.rafId = requestAnimationFrame(animateCoordGlide);
    }
  }

  syncUserMarkerHeadingRotation(map, userMarkerRef, heading);
}

/**
 * Creates or updates the Destination Pin marker.
 * The bottom pointer tip of the pin is anchored strictly at the exact dropped coordinate.
 * Any scaling transforms grow upwards from the needle tip (origin: 16px 44px).
 */
export function updateDestinationMarker(
  map: MapLibreMap,
  destMarkerRef: React.MutableRefObject<Marker | null>,
  destination: { lat: number; lng: number; name: string } | null,
  isNavigating: boolean,
  onMapClick: (coords: LatLng) => void
) {
  if (!destination) {
    if (destMarkerRef.current) {
      destMarkerRef.current.remove();
      destMarkerRef.current = null;
    }
    return;
  }

  if (!destMarkerRef.current) {
    const el = document.createElement('div');
    el.className = 'destination-marker cursor-grab active:cursor-grabbing transition-transform duration-200 hover:scale-110 animate-in fade-in zoom-in-75 duration-200';
    el.style.width = '32px';
    el.style.height = '44px';
    el.style.transformOrigin = '16px 44px'; // Strictly pivot around the needle tip

    // Crisp SVG Pin with needle tip terminating precisely at bottom-center (16px, 44px)
    el.innerHTML = `
      <svg width="32" height="44" viewBox="0 0 32 44" fill="none" xmlns="http://www.w3.org/2000/svg" style="display:block; overflow:visible;">
        <!-- Needle shadow -->
        <ellipse cx="16" cy="43.5" rx="3.5" ry="1.2" fill="rgba(0,0,0,0.6)" />
        <!-- Pin Body -->
        <path d="M16 43.5 C 16 43.5, 2.5 24, 2.5 15 C 2.5 7.544 8.544 1.5 16 1.5 C 23.456 1.5 29.5 7.544 29.5 15 C 29.5 24, 16 43.5, 16 43.5 Z" fill="#0ea5e9" stroke="#000000" stroke-width="2.5" stroke-linejoin="round"/>
        <!-- Inner Core -->
        <circle cx="16" cy="15" r="5" fill="#ffffff" stroke="#0284c7" stroke-width="1.5"/>
      </svg>
    `;

    const marker = new Marker({
      element: el,
      draggable: !isNavigating,
      anchor: 'bottom', // Anchors (16px, 44px) to the exact GPS coordinate
    })
      .setLngLat([destination.lng, destination.lat])
      .addTo(map);

    marker.on('dragend', () => {
      const lngLat = marker.getLngLat();
      onMapClick([lngLat.lat, lngLat.lng]);
    });

    destMarkerRef.current = marker;
  } else {
    destMarkerRef.current.setLngLat([destination.lng, destination.lat]);
    destMarkerRef.current.setDraggable(!isNavigating);
  }
}

const VENUE_CATEGORY_COLORS: Record<VenueCategoryGroup, { bg: string; ring: string }> = {
  food: { bg: '#ea580c', ring: 'rgba(251, 146, 60, 0.45)' },
  cafe: { bg: '#d97706', ring: 'rgba(251, 191, 36, 0.45)' },
  fuel: { bg: '#059669', ring: 'rgba(52, 211, 153, 0.45)' },
  shop: { bg: '#7c3aed', ring: 'rgba(167, 139, 250, 0.45)' },
  park: { bg: '#16a34a', ring: 'rgba(74, 222, 128, 0.45)' },
  health: { bg: '#e11d48', ring: 'rgba(251, 113, 133, 0.45)' },
  hotel: { bg: '#4f46e5', ring: 'rgba(129, 140, 248, 0.45)' },
  bank: { bg: '#0284c7', ring: 'rgba(56, 189, 248, 0.45)' },
  place: { bg: '#0ea5e9', ring: 'rgba(56, 189, 248, 0.45)' },
};

function getVenueCategorySvg(group: VenueCategoryGroup): string {
  switch (group) {
    case 'cafe':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"/><line x1="6" x2="6" y1="2" y2="4"/><line x1="10" x2="10" y1="2" y2="4"/><line x1="14" x2="14" y1="2" y2="4"/></svg>`;
    case 'food':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/></svg>`;
    case 'fuel':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" x2="15" y1="22" y2="22"/><line x1="4" x2="14" y1="9" y2="9"/><path d="M14 22V4a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v18"/><path d="M14 13h2a2 2 0 0 1 2 2v2a2 2 0 0 0 2 2h0a2 2 0 0 0 2-2V9.83a2 2 0 0 0-.59-1.42L18 5"/></svg>`;
    case 'shop':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`;
    case 'park':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 14 3 3.3a1 1 0 0 1-.7 1.7H4.7a1 1 0 0 1-.7-1.7L7 14h-.3a1 1 0 0 1-.7-1.7L9 9h-.2A1 1 0 0 1 8 7.3L12 3l4 4.3a1 1 0 0 1-.8 1.7H15l3 3.3a1 1 0 0 1-.7 1.7H17Z"/><path d="M12 22v-3"/></svg>`;
    case 'health':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`;
    case 'hotel':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/></svg>`;
    case 'bank':
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" x2="21" y1="22" y2="22"/><line x1="6" x2="6" y1="18" y2="11"/><line x1="10" x2="10" y1="18" y2="11"/><line x1="14" x2="14" y1="18" y2="11"/><line x1="18" x2="18" y1="18" y2="11"/><polygon points="12 2 20 7 4 7"/></svg>`;
    default:
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>`;
  }
}

/**
 * Renders clickable OpenStreetMap Overpass venue pins on the map canvas during place exploration.
 * Selecting a pin elevates it visually with a crisp name caption; clicking never drops a route pin accidentally.
 */
export function updateExploreVenueMarkers(
  map: MapLibreMap,
  venueMarkersRef: React.MutableRefObject<Map<string, Marker>>,
  venues: VenuePlace[],
  selectedVenueId: string | null,
  isNavigating: boolean,
  hasActiveDestination: boolean,
  onSelectVenue: (venue: VenuePlace) => void
) {
  const showPins = !isNavigating && !hasActiveDestination && venues.length > 0;

  if (!showPins) {
    if (venueMarkersRef.current.size > 0) {
      venueMarkersRef.current.forEach((m) => m.remove());
      venueMarkersRef.current.clear();
    }
    return;
  }

  const nextIds = new Set(venues.map((v) => v.id));

  // Remove stale markers no longer in current Overpass result set
  venueMarkersRef.current.forEach((marker, id) => {
    if (!nextIds.has(id)) {
      marker.remove();
      venueMarkersRef.current.delete(id);
    }
  });

  venues.forEach((venue) => {
    const isSelected = venue.id === selectedVenueId;
    const palette = VENUE_CATEGORY_COLORS[venue.categoryGroup] || VENUE_CATEGORY_COLORS.place;
    const existing = venueMarkersRef.current.get(venue.id);

    const buildPinMarkup = (selected: boolean) => {
      const size = selected ? 36 : 30;
      const bg = selected ? '#0ea5e9' : palette.bg;
      const border = selected ? '#ffffff' : '#09090b';
      const shadow = selected
        ? `0 0 0 4px rgba(56, 189, 248, 0.35), 0 8px 20px rgba(0, 0, 0, 0.7)`
        : `0 4px 12px rgba(0, 0, 0, 0.65)`;

      return `
        <div class="flex flex-col items-center pointer-events-auto">
          <div style="width:${size}px;height:${size}px;background:${bg};border:2.5px solid ${border};box-shadow:${shadow};" class="rounded-full flex items-center justify-center transition-transform duration-150 hover:scale-110 active:scale-95">
            ${getVenueCategorySvg(venue.categoryGroup)}
          </div>
          <div class="mt-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold tracking-tight whitespace-nowrap max-w-[130px] truncate ${
            selected
              ? 'bg-zinc-950/95 text-white border border-sky-400/50 shadow-lg'
              : 'bg-zinc-950/85 text-zinc-200 border border-white/10 shadow'
          }" style="backdrop-filter: blur(8px);">
            ${venue.name.replace(/</g, '&lt;').replace(/>/g, '&gt;')}
          </div>
        </div>
      `;
    };

    if (!existing) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'explore-venue-marker cursor-pointer select-none focus:outline-none';
      el.style.zIndex = isSelected ? '30' : '10';
      el.dataset.selected = String(isSelected);
      (el as any).__venueData = venue;
      el.innerHTML = buildPinMarkup(isSelected);
      el.setAttribute('aria-label', `${venue.name} - ${venue.categoryLabel}`);

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const latestVenue = (el as any).__venueData as VenuePlace | undefined;
        if (latestVenue) {
          onSelectVenue(latestVenue);
        }
      });

      const marker = new Marker({
        element: el,
        anchor: 'center',
      })
        .setLngLat([venue.lng, venue.lat])
        .addTo(map);

      venueMarkersRef.current.set(venue.id, marker);
    } else {
      existing.setLngLat([venue.lng, venue.lat]);
      const el = existing.getElement();
      (el as any).__venueData = venue;
      el.setAttribute('aria-label', `${venue.name} - ${venue.categoryLabel}`);
      const prevSelected = el.dataset.selected === 'true';
      if (prevSelected !== isSelected) {
        el.innerHTML = buildPinMarkup(isSelected);
        el.style.zIndex = isSelected ? '30' : '10';
      }
      el.dataset.selected = String(isSelected);
    }
  });
}
