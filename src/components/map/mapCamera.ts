import { Map as MapLibreMap, LngLatBounds } from 'maplibre-gl';
import { LatLng, RouteData, VenuePlace } from '../../types';
import { smoothAngle } from '../../services/turfMathService';

export interface SafePadding {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Dynamically measures all physical UI obstructions on top of the map:
 * - Top: Search Bar (#search-bar-container) in preview mode, or Navigation Maneuver Card (#nav-top-card) in nav mode
 * - Bottom: Route Bottom Sheet (#route-bottom-sheet) in preview mode, or Navigation Dashboard HUD (#nav-bottom-hud) in nav mode
 * - Right: Floating action controls (compass, layer switcher, locate button, recenter button)
 *
 * Computes exact pixel padding bounds so the fitted route geometry sits perfectly in the unobstructed safe zone.
 */
export function getScreenSafePadding(
  container: HTMLElement | null,
  isNavigating: boolean,
  isRouteSheetCollapsed = false
): SafePadding {
  const containerW = container?.clientWidth || window.innerWidth || 400;
  const containerH = container?.clientHeight || window.innerHeight || 600;

  let topInset = 0;
  let bottomInset = 0;
  let leftInset = Math.max(Math.round(containerW * 0.06), 24);
  let rightInset = Math.max(Math.round(containerW * 0.06), 24);

  if (isNavigating) {
    // 1. Top Obstruction: Navigation Instructions Card (#nav-top-card)
    const topCard = document.getElementById('nav-top-card');
    if (topCard) {
      const rect = topCard.getBoundingClientRect();
      topInset = rect.bottom > 20 && rect.bottom < containerH * 0.5 ? Math.round(rect.bottom) : 140;
    } else {
      topInset = 140;
    }
    // Safe margin so top of route doesn't touch the maneuver card
    topInset += 20;

    // 2. Bottom Obstruction: Bottom Navigation HUD (#nav-bottom-hud)
    const bottomHud = document.getElementById('nav-bottom-hud');
    if (bottomHud) {
      const rect = bottomHud.getBoundingClientRect();
      const measuredBottom = Math.round(containerH - rect.top);
      bottomInset = measuredBottom > 20 && measuredBottom < containerH * 0.5 ? measuredBottom : 110;
    } else {
      bottomInset = 110;
    }
    // Safe margin so bottom of route doesn't touch the navigation HUD
    bottomInset += 20;

    // Right side margin to clear floating re-center / next step buttons
    rightInset = Math.max(rightInset, 72);
  } else {
    // 1. Top Obstruction: Search Bar (#search-bar-container)
    const searchBar = document.getElementById('search-bar-container');
    if (searchBar) {
      const rect = searchBar.getBoundingClientRect();
      topInset = Math.round(rect.bottom);
    } else {
      topInset = 110;
    }
    // Safe margin so top of route doesn't touch the search bar
    topInset += 22;

    // 2. Bottom Obstruction: Route Bottom Sheet (#route-bottom-sheet)
    const bottomSheet = document.getElementById('route-bottom-sheet');
    if (bottomSheet) {
      const rect = bottomSheet.getBoundingClientRect();
      if (rect.top > 0 && rect.top < containerH) {
        bottomInset = Math.round(containerH - rect.top);
      } else {
        bottomInset = isRouteSheetCollapsed ? 120 : 310;
      }
    } else {
      const cssHeight = parseInt(
        document.documentElement.style.getPropertyValue('--route-sheet-height') || '0',
        10
      );
      if (cssHeight > 0) {
        bottomInset = cssHeight;
      } else {
        bottomInset = isRouteSheetCollapsed ? 120 : 310;
      }
    }
    // Safe margin so bottom of route doesn't touch the route sheet
    bottomInset += 20;

    // Right side margin to clear floating map controls (compass, layers, locate)
    rightInset = Math.max(rightInset, 68);
  }

  // Safety clamps: ensure available height and width are never collapsed to 0
  const availableH = containerH - (topInset + bottomInset);
  if (availableH < 140) {
    const overflow = 140 - availableH;
    topInset = Math.max(60, topInset - Math.round(overflow * 0.4));
    bottomInset = Math.max(80, bottomInset - Math.round(overflow * 0.6));
  }

  const availableW = containerW - (leftInset + rightInset);
  if (availableW < 120) {
    leftInset = 20;
    rightInset = 20;
  }

  return {
    top: topInset,
    bottom: bottomInset,
    left: leftInset,
    right: rightInset,
  };
}

/**
 * Frames the route within the visible viewport above the route bottom sheet in a single smooth, direct motion.
 * Uses cameraForBounds + easeTo with dynamic safe padding and pitch/padding normalization.
 */
export function fitRouteBounds(
  map: MapLibreMap,
  route: RouteData,
  isRouteSheetCollapsed = false,
  duration = 800
) {
  if (!route.geometry || route.geometry.length < 2) return;

  const bounds = new LngLatBounds();
  route.geometry.forEach((pt) => {
    bounds.extend([pt[1], pt[0]]);
  });

  const container = map.getContainer();
  const padding = getScreenSafePadding(container, false, isRouteSheetCollapsed);

  // Normalize pitch, bearing, and padding on transform to 0 during bounding box calculation
  // to avoid perspective projection distortion and additive padding compounding
  const transform = (map as any).transform;
  const origPitch = transform ? transform.pitch : map.getPitch();
  const origBearing = transform ? transform.bearing : map.getBearing();
  const origPadding = transform ? { ...transform.padding } : { top: 0, bottom: 0, left: 0, right: 0 };

  if (transform) {
    transform.pitch = 0;
    transform.bearing = 0;
    transform.padding = { top: 0, bottom: 0, left: 0, right: 0 };
  }

  const targetCamera = map.cameraForBounds(bounds, {
    padding,
    maxZoom: 16.5,
  });

  if (transform) {
    transform.pitch = origPitch;
    transform.bearing = origBearing;
    transform.padding = origPadding;
  }

  if (targetCamera && targetCamera.center && typeof targetCamera.zoom === 'number') {
    map.easeTo({
      center: targetCamera.center,
      zoom: targetCamera.zoom,
      bearing: 0,
      pitch: 0,
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      duration,
      easing: (t) => 1 - Math.pow(1 - t, 3), // Smooth cubic ease-out
    });
  }
}

/**
 * Frames the entire route overview during active turn-by-turn navigation.
 * Centers the route cleanly in the unobstructed safe zone between the upper navigation card
 * and the bottom navigation HUD, resetting pitch and transform padding to 0.
 */
export function fitNavRouteOverview(
  map: MapLibreMap,
  route: RouteData,
  currentLocation?: LatLng | null,
  duration = 750
) {
  if (!route.geometry || route.geometry.length < 2) return;

  const bounds = new LngLatBounds();
  route.geometry.forEach((pt) => {
    bounds.extend([pt[1], pt[0]]);
  });
  if (currentLocation) {
    bounds.extend([currentLocation[1], currentLocation[0]]);
  }

  const container = map.getContainer();
  const padding = getScreenSafePadding(container, true);

  // CRITICAL PITCH & PADDING NORMALIZATION:
  // During navigation, followNavigationCamera sets transform.pitch = 48 and transform.padding.top = ~450px!
  // If not reset, MapLibre's cameraForBounds adds the 450px top padding ON TOP of the safe padding,
  // causing the camera to compute a tiny usable height, zooming out to space and pushing the route
  // down to the very bottom of the screen.
  // By clearing transform pitch, bearing, and padding before cameraForBounds and easing to padding: 0,
  // the route is calculated with the true safe viewport and centered squarely between the top card and HUD.
  const transform = (map as any).transform;
  const origPitch = transform ? transform.pitch : map.getPitch();
  const origBearing = transform ? transform.bearing : map.getBearing();
  const origPadding = transform ? { ...transform.padding } : { top: 0, bottom: 0, left: 0, right: 0 };

  if (transform) {
    transform.pitch = 0;
    transform.bearing = 0;
    transform.padding = { top: 0, bottom: 0, left: 0, right: 0 };
  }

  const targetCamera = map.cameraForBounds(bounds, {
    padding,
    maxZoom: 16.5,
  });

  // Restore transform so easeTo animates smoothly from current 3D position
  if (transform) {
    transform.pitch = origPitch;
    transform.bearing = origBearing;
    transform.padding = origPadding;
  }

  if (targetCamera && targetCamera.center && typeof targetCamera.zoom === 'number') {
    map.easeTo({
      center: targetCamera.center,
      zoom: targetCamera.zoom,
      bearing: 0,
      pitch: 0,
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      duration,
      easing: (t) => 1 - Math.pow(1 - t, 3), // Smooth cubic ease-out
    });
  }
}

/**
 * 60 FPS Follow Camera during active turn-by-turn navigation (48 deg Perspective)
 * Synchronized with the constant-speed marker interpolation for fluid, Google Maps-like driving movement.
 */
export function followNavigationCamera(
  map: MapLibreMap,
  targetCoord: LatLng,
  targetHeading: number | null | undefined,
  standardNavZoom: number,
  durationMs = 1000
) {
  const currentBearing = map.getBearing();
  let bearingToUse = currentBearing;
  if (typeof targetHeading === 'number' && !isNaN(targetHeading)) {
    const absDiff = Math.abs((((targetHeading - currentBearing) % 360) + 540) % 360 - 180);
    // Dampen minor straight-road jitter while rotating swiftly around corners
    const turnFactor = absDiff >= 20 ? Math.min(0.88, 0.58 + (absDiff / 120) * 0.32) : 0.48;
    bearingToUse = smoothAngle(currentBearing, targetHeading, turnFactor);
  }

  // Balanced positioning: ~52% from top, ~48% from bottom
  const viewportHeight = window.innerHeight || 600;
  const navTopPadding = Math.min(viewportHeight * 0.52, viewportHeight - 150);

  map.easeTo({
    center: [targetCoord[1], targetCoord[0]],
    zoom: standardNavZoom,
    bearing: bearingToUse,
    pitch: 48,
    padding: { top: navTopPadding, bottom: 0, left: 0, right: 0 },
    duration: durationMs,
    easing: (t) => t, // Constant velocity linear pacing
  });
}

/**
 * Recenters the map to the target location
 */
export function recenterMapCamera(
  map: MapLibreMap,
  targetCoord: LatLng,
  isNavigating: boolean,
  targetHeading?: number | null,
  standardNavZoom = 17
) {
  const bearing =
    typeof targetHeading === 'number' && !isNaN(targetHeading) ? targetHeading : 0;

  const viewportHeight = window.innerHeight || 600;
  const navTopPadding = Math.min(viewportHeight * 0.52, viewportHeight - 150);

  map.flyTo({
    center: [targetCoord[1], targetCoord[0]],
    zoom: isNavigating ? standardNavZoom : 16,
    bearing: isNavigating ? bearing : 0,
    pitch: isNavigating ? 48 : 0,
    padding: isNavigating
      ? { top: navTopPadding, bottom: 0, left: 0, right: 0 }
      : { top: 0, bottom: 0, left: 0, right: 0 },
    duration: 800,
  });
}

/**
 * Frames all discovered Overpass venues inside the unobstructed viewport (clearing top SearchBar
 * and optional bottom PlaceDetailsSheet).
 */
export function fitExploreBounds(
  map: MapLibreMap,
  venues: VenuePlace[],
  hasSelectedSheet = false,
  duration = 700
) {
  if (!venues || venues.length === 0) return;

  const container = map.getContainer();
  const containerW = container?.clientWidth || window.innerWidth || 400;
  const containerH = container?.clientHeight || window.innerHeight || 600;

  const searchBar = document.getElementById('search-bar-container');
  const topInset = (searchBar ? Math.round(searchBar.getBoundingClientRect().bottom) : 108) + 28;

  let bottomInset = 48;
  if (hasSelectedSheet) {
    const placeSheet = document.getElementById('place-details-sheet');
    if (placeSheet) {
      const rect = placeSheet.getBoundingClientRect();
      bottomInset = rect.top > 0 && rect.top < containerH ? Math.round(containerH - rect.top) + 24 : 320;
    } else {
      bottomInset = 320;
    }
  }

  const padding: SafePadding = {
    top: topInset,
    bottom: Math.min(bottomInset, Math.round(containerH * 0.55)),
    left: Math.max(Math.round(containerW * 0.08), 32),
    right: Math.max(Math.round(containerW * 0.08), 68),
  };

  if (venues.length === 1) {
    map.easeTo({
      center: [venues[0].lng, venues[0].lat],
      zoom: Math.min(Math.max(map.getZoom(), 15), 16),
      bearing: 0,
      pitch: 0,
      padding,
      duration,
    });
    return;
  }

  const bounds = new LngLatBounds();
  venues.forEach((v) => bounds.extend([v.lng, v.lat]));

  const transform = (map as any).transform;
  const origPitch = transform ? transform.pitch : map.getPitch();
  const origBearing = transform ? transform.bearing : map.getBearing();
  const origPadding = transform ? { ...transform.padding } : { top: 0, bottom: 0, left: 0, right: 0 };

  if (transform) {
    transform.pitch = 0;
    transform.bearing = 0;
    transform.padding = { top: 0, bottom: 0, left: 0, right: 0 };
  }

  const targetCamera = map.cameraForBounds(bounds, {
    padding,
    maxZoom: 16,
  });

  if (transform) {
    transform.pitch = origPitch;
    transform.bearing = origBearing;
    transform.padding = origPadding;
  }

  if (targetCamera && targetCamera.center && typeof targetCamera.zoom === 'number') {
    map.easeTo({
      center: targetCamera.center,
      zoom: targetCamera.zoom,
      bearing: 0,
      pitch: 0,
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      duration,
      easing: (t) => 1 - Math.pow(1 - t, 3),
    });
  }
}

/**
 * Smoothly brings a tapped venue pin into the safe visual center above the PlaceDetailsSheet.
 */
export function focusVenueInSafeZone(map: MapLibreMap, venue: VenuePlace, duration = 450) {
  const container = map.getContainer();
  const containerH = container?.clientHeight || window.innerHeight || 600;
  const searchBar = document.getElementById('search-bar-container');
  const placeSheet = document.getElementById('place-details-sheet');

  const topInset = (searchBar ? Math.round(searchBar.getBoundingClientRect().bottom) : 108) + 16;
  const bottomInset = placeSheet
    ? Math.max(180, Math.round(containerH - placeSheet.getBoundingClientRect().top) + 20)
    : 280;

  map.easeTo({
    center: [venue.lng, venue.lat],
    zoom: Math.max(map.getZoom(), 15.2),
    pitch: 0,
    padding: {
      top: topInset,
      bottom: Math.min(bottomInset, Math.round(containerH * 0.52)),
      left: 24,
      right: 64,
    },
    duration,
    easing: (t) => 1 - Math.pow(1 - t, 3),
  });
}
