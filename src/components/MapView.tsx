import React, { useEffect, useMemo, useRef, useCallback } from 'react';
import { Map as MapLibreMap, Marker } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { LatLng, MapStyle, RouteData, UserLocation, VenuePlace } from '../types';
import { useExactViewport } from '../hooks/useExactViewport';
import { buildIndexedRoute, IndexedRoute } from '../services/turfMathService';
import {
  MAP_STYLES,
  updateRouteLayer,
  updateStreetLighting,
  STREET_LIGHTS_LAYER_ID,
  updateUserLocationMarker,
  syncUserMarkerHeadingRotation,
  getVisualMarkerState,
  getMarkerGlideDuration,
  updateDestinationMarker,
  updateExploreVenueMarkers,
  fitRouteBounds,
  fitNavRouteOverview,
  fitExploreBounds,
  focusVenueInSafeZone,
  followNavigationCamera,
  recenterMapCamera,
} from './map';

interface Props {
  userLocation: UserLocation | null;
  destination: { lat: number; lng: number; name: string } | null;
  route: RouteData | null;
  mapStyle: MapStyle;
  isNavigating: boolean;
  activeNavLocation: LatLng | null;
  activeNavRouteDist?: number | null;
  hasDestination: boolean;
  onMapClick: (coords: LatLng) => void;
  onMapTapWithDestination?: () => void;
  onMapReady?: (map: MapLibreMap) => void;
  isFollowingUser?: boolean;
  isRouteOverview?: boolean;
  onUserPanOrZoom?: () => void;
  targetHeading?: number | null;
  currentSpeed?: number;
  standardNavZoom?: number;
  recenterTrigger?: number;
  onBearingChange?: (bearing: number) => void;
  isRouteSheetCollapsed?: boolean;
  hasExploreQuery?: boolean;
  explorePlaces?: VenuePlace[];
  selectedVenue?: VenuePlace | null;
  onSelectExploreVenue?: (venue: VenuePlace) => void;
  onDismissSelectedVenue?: () => void;
  onExploreBoundsMoved?: () => void;
}

export const MapView: React.FC<Props> = ({
  userLocation,
  destination,
  route,
  mapStyle,
  isNavigating,
  activeNavLocation,
  activeNavRouteDist = null,
  hasDestination,
  onMapClick,
  onMapTapWithDestination,
  onMapReady,
  isFollowingUser = true,
  isRouteOverview = false,
  onUserPanOrZoom,
  targetHeading,
  currentSpeed,
  standardNavZoom = 17,
  recenterTrigger,
  onBearingChange,
  isRouteSheetCollapsed = false,
  hasExploreQuery = false,
  explorePlaces = [],
  selectedVenue = null,
  onSelectExploreVenue,
  onDismissSelectedVenue,
  onExploreBoundsMoved,
}) => {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<MapLibreMap | null>(null);
  const userMarkerRef = useRef<Marker | null>(null);
  const destMarkerRef = useRef<Marker | null>(null);
  const venueMarkersRef = useRef<Map<string, Marker>>(new Map());
  const routeRef = useRef<RouteData | null>(route);
  routeRef.current = route;

  const indexedRoute = useMemo<IndexedRoute | null>(
    () => (route?.geometry ? buildIndexedRoute(route.geometry) : null),
    [route]
  );
  const indexedRouteRef = useRef<IndexedRoute | null>(indexedRoute);
  indexedRouteRef.current = indexedRoute;

  const isInitialMountRef = useRef(true);
  const lastFramedDestKeyRef = useRef<string | null>(null);
  const lastExploreBatchKeyRef = useRef<string | null>(null);
  const isProgrammaticExploreMoveRef = useRef(false);
  const prevIsNavigatingRef = useRef(isNavigating);
  const lastFollowCameraKeyRef = useRef<string | null>(null);

  // Apply unconstrained physical dimensions on mobile viewport
  useExactViewport(mapContainerRef, mapInstanceRef);

  // Fresh mutable refs for event handlers to avoid reattaching listeners
  const isNavigatingRef = useRef(isNavigating);
  isNavigatingRef.current = isNavigating;

  const activeNavLocationRef = useRef(activeNavLocation);
  activeNavLocationRef.current = activeNavLocation;

  const targetHeadingRef = useRef(targetHeading);
  targetHeadingRef.current = targetHeading;

  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;

  const mapStyleRef = useRef(mapStyle);
  mapStyleRef.current = mapStyle;

  const hasDestinationRef = useRef(hasDestination);
  hasDestinationRef.current = hasDestination;

  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;

  const onMapTapWithDestinationRef = useRef(onMapTapWithDestination);
  onMapTapWithDestinationRef.current = onMapTapWithDestination;

  const onUserPanOrZoomRef = useRef(onUserPanOrZoom);
  onUserPanOrZoomRef.current = onUserPanOrZoom;

  const onBearingChangeRef = useRef(onBearingChange);
  onBearingChangeRef.current = onBearingChange;

  const isRouteSheetCollapsedRef = useRef(isRouteSheetCollapsed);
  isRouteSheetCollapsedRef.current = isRouteSheetCollapsed;

  const explorePlacesRef = useRef(explorePlaces);
  explorePlacesRef.current = explorePlaces;

  const hasExploreQueryRef = useRef(hasExploreQuery);
  hasExploreQueryRef.current = hasExploreQuery;

  const selectedVenueRef = useRef(selectedVenue);
  selectedVenueRef.current = selectedVenue;

  const onSelectExploreVenueRef = useRef(onSelectExploreVenue);
  onSelectExploreVenueRef.current = onSelectExploreVenue;

  const onDismissSelectedVenueRef = useRef(onDismissSelectedVenue);
  onDismissSelectedVenueRef.current = onDismissSelectedVenue;

  const onExploreBoundsMovedRef = useRef(onExploreBoundsMoved);
  onExploreBoundsMovedRef.current = onExploreBoundsMoved;

  const handleMarkerSelectVenue = useCallback((venue: VenuePlace) => {
    onSelectExploreVenueRef.current?.(venue);
  }, []);

  // Frame-synced passed/remaining route updater: only triggered by actual visual marker progress
  const handleMarkerFrame = useCallback((visualPos: LatLng, visualDistMeters: number | null) => {
    const map = mapInstanceRef.current;
    const curRoute = routeRef.current;
    if (!map || !curRoute || !isNavigatingRef.current) return;
    updateRouteLayer(
      map,
      curRoute,
      true,
      visualPos,
      indexedRouteRef.current,
      visualDistMeters
    );
  }, []);

  // 1. Initialize MapLibre GL Map
  useEffect(() => {
    if (!mapContainerRef.current) return;

    const initialCenter: [number, number] = userLocation
      ? [userLocation.lng, userLocation.lat]
      : [0, 20];
    const initialZoom = userLocation ? 14 : 2;

    const map = new MapLibreMap({
      container: mapContainerRef.current,
      style: MAP_STYLES[mapStyle] as any,
      center: initialCenter,
      zoom: initialZoom,
      pitchWithRotate: true,
      dragRotate: true,
      touchPitch: true,
      touchZoomRotate: true,
      trackResize: true,
      attributionControl: false,
    });

    mapInstanceRef.current = map;

    // Gracefully handle missing sprite icons to keep console clean
    map.on('styleimagemissing', (e) => {
      const id = e.id;
      if (!map.hasImage(id)) {
        // Provide a 1x1 transparent pixel placeholder
        const emptyImage = new ImageData(1, 1);
        map.addImage(id, emptyImage);
      }
    });

    map.on('load', () => {
      map.resize();
      setTimeout(() => map.resize(), 100);
      setTimeout(() => map.resize(), 500);
      onMapReady?.(map);
      const visual = getVisualMarkerState();
      updateRouteLayer(
        map,
        routeRef.current,
        isNavigatingRef.current,
        visual.pos || activeNavLocationRef.current,
        indexedRouteRef.current,
        visual.routeDistMeters
      );
      updateStreetLighting(map, mapStyleRef.current);
    });

    map.on('style.load', () => {
      const visual = getVisualMarkerState();
      updateRouteLayer(
        map,
        routeRef.current,
        isNavigatingRef.current,
        visual.pos || activeNavLocationRef.current,
        indexedRouteRef.current,
        visual.routeDistMeters
      );
      updateStreetLighting(map, mapStyleRef.current);
    });

    map.on('rotate', () => {
      onBearingChangeRef.current?.(map.getBearing());
      const activeHeading = isNavigatingRef.current
        ? targetHeadingRef.current
        : userLocationRef.current?.heading;
      syncUserMarkerHeadingRotation(map, userMarkerRef, activeHeading);
    });

    // Re-apply route and ambient lights after style changes or tile loading completion
    const ensureRouteAndLightsMounted = () => {
      const style = (map as any)?.style;
      if (!style || !style._loaded) return;

      const isDark = mapStyleRef.current === 'dark' || mapStyleRef.current === 'midnight';
      if (isDark && !map.getLayer(STREET_LIGHTS_LAYER_ID)) {
        updateStreetLighting(map, mapStyleRef.current);
      }

      if (routeRef.current) {
        const sourceId = 'active-route-source';
        if (!map.getSource(sourceId)) {
          const visual = getVisualMarkerState();
          updateRouteLayer(
            map,
            routeRef.current,
            isNavigatingRef.current,
            visual.pos || activeNavLocationRef.current,
            indexedRouteRef.current,
            visual.routeDistMeters
          );
        }
      }
    };

    map.on('styledata', ensureRouteAndLightsMounted);
    map.on('idle', ensureRouteAndLightsMounted);

    let lastDblClickTime = 0;
    let lastGestureEndTime = 0;
    let clickDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const cancelPendingClick = () => {
      if (clickDebounceTimer) {
        clearTimeout(clickDebounceTimer);
        clickDebounceTimer = null;
      }
    };

    map.on('dblclick', () => {
      lastDblClickTime = Date.now();
      cancelPendingClick();
    });

    map.on('zoomend', (e) => {
      lastGestureEndTime = Date.now();
      cancelPendingClick();
      if (
        e.originalEvent &&
        !isNavigatingRef.current &&
        !hasDestinationRef.current &&
        (explorePlacesRef.current.length > 0 || hasExploreQueryRef.current) &&
        !isProgrammaticExploreMoveRef.current
      ) {
        onExploreBoundsMovedRef.current?.();
      }
    });
    map.on('dragend', (e) => {
      lastGestureEndTime = Date.now();
      cancelPendingClick();
      if (
        e.originalEvent &&
        !isNavigatingRef.current &&
        !hasDestinationRef.current &&
        (explorePlacesRef.current.length > 0 || hasExploreQueryRef.current) &&
        !isProgrammaticExploreMoveRef.current
      ) {
        onExploreBoundsMovedRef.current?.();
      }
    });

    // Detect user manual pan/zoom to suspend auto-centering & cancel clicks
    map.on('dragstart', (e) => {
      cancelPendingClick();
      if (e.originalEvent) onUserPanOrZoomRef.current?.();
    });
    map.on('rotatestart', (e) => {
      cancelPendingClick();
      if (e.originalEvent) onUserPanOrZoomRef.current?.();
    });
    map.on('pitchstart', (e) => {
      cancelPendingClick();
      if (e.originalEvent) onUserPanOrZoomRef.current?.();
    });
    map.on('zoomstart', (e) => {
      cancelPendingClick();
      if (e.originalEvent) onUserPanOrZoomRef.current?.();
    });
    map.on('movestart', cancelPendingClick);
    map.on('touchstart', (e) => {
      if (e.points && e.points.length > 1) {
        cancelPendingClick();
      }
    });

    // Click handler on map canvas with single-tap gesture debounce
    map.on('click', (e) => {
      if (isNavigatingRef.current) return;
      if (map.isMoving() || map.isZooming()) return;

      const originalEvent = e.originalEvent as MouseEvent;
      if (originalEvent && originalEvent.detail > 1) {
        cancelPendingClick();
        return;
      }

      if (Date.now() - lastDblClickTime < 600) {
        cancelPendingClick();
        return;
      }
      if (Date.now() - lastGestureEndTime < 400) {
        cancelPendingClick();
        return;
      }

      cancelPendingClick();

      const clickedLat = e.lngLat.lat;
      const clickedLng = e.lngLat.lng;

      clickDebounceTimer = setTimeout(() => {
        clickDebounceTimer = null;
        if (map.isMoving() || map.isZooming()) return;
        if (Date.now() - lastDblClickTime < 600) return;
        if (Date.now() - lastGestureEndTime < 400) return;

        if (hasDestinationRef.current) {
          // A destination is picked: clicking the map NEVER rechooses another destination!
          // As requested, it can only be cancelled by the X close button in the bottom navigation info sheet.
          onMapTapWithDestinationRef.current?.();
          return;
        }

        if (explorePlacesRef.current.length > 0) {
          // In venue explore mode, tapping empty canvas dismisses an open venue sheet without wiping pins
          if (selectedVenueRef.current) {
            onDismissSelectedVenueRef.current?.();
          }
          return;
        }

        onMapClickRef.current?.([clickedLat, clickedLng]);
      }, 190);
    });

    const handleResize = () => map.resize();
    const resizeObserver = new ResizeObserver(handleResize);
    if (mapContainerRef.current) {
      resizeObserver.observe(mapContainerRef.current);
    }

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', handleResize);
    }

    return () => {
      cancelPendingClick();
      resizeObserver.disconnect();
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', handleResize);
      }
      venueMarkersRef.current.forEach((m) => m.remove());
      venueMarkersRef.current.clear();
      map.remove();
      mapInstanceRef.current = null;
    };
  }, []);

  // 2. Map Style Switcher
  useEffect(() => {
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      return;
    }
    const map = mapInstanceRef.current;
    if (!map) return;
    map.setStyle(MAP_STYLES[mapStyle] as any);
  }, [mapStyle]);

  // 3. Update route on map and frame bounds ONLY when a new destination/route/style loads.
  // During navigation, continuous passed-route paling is driven directly by handleMarkerFrame so it never jumps ahead of the dot!
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    const visual = getVisualMarkerState();
    updateRouteLayer(
      map,
      route,
      isNavigating,
      isNavigating ? visual.pos || activeNavLocationRef.current : null,
      indexedRoute,
      isNavigating ? (activeNavRouteDist === null ? null : visual.routeDistMeters) : null
    );
    updateStreetLighting(map, mapStyle);

    if (route && !isNavigating) {
      const destKey = `${route.destinationName}-${route.endPoint[0].toFixed(5)}-${route.endPoint[1].toFixed(5)}`;
      if (lastFramedDestKeyRef.current !== destKey) {
        lastFramedDestKeyRef.current = destKey;
        fitRouteBounds(map, route, isRouteSheetCollapsed);
      }
    } else if (!route) {
      lastFramedDestKeyRef.current = null;
    }
  }, [route, indexedRoute, isNavigating, mapStyle]);

  // Re-frame the route in the safe zone above the bottom sheet whenever active navigation ends
  useEffect(() => {
    const wasNavigating = prevIsNavigatingRef.current;
    prevIsNavigatingRef.current = isNavigating;

    const map = mapInstanceRef.current;
    if (!map) return;

    if (wasNavigating && !isNavigating && route) {
      // Clear key lock so bounds can re-frame cleanly
      lastFramedDestKeyRef.current = `${route.destinationName}-${route.endPoint[0].toFixed(5)}-${route.endPoint[1].toFixed(5)}`;
      // Allow DOM update so RouteBottomSheet mounts and can be measured
      setTimeout(() => {
        if (mapInstanceRef.current && routeRef.current) {
          fitRouteBounds(mapInstanceRef.current, routeRef.current, isRouteSheetCollapsedRef.current, 850);
        }
      }, 50);
    }
  }, [isNavigating, route]);

  // Re-frame route smoothly when user toggles sheet between collapsed and expanded states
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || isNavigating || !route) return;
    fitRouteBounds(map, route, isRouteSheetCollapsed, 450);
  }, [isRouteSheetCollapsed]);

  // ResizeObserver to automatically update camera framing when UI sheets or cards resize dynamically
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const handleUIResize = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        const curMap = mapInstanceRef.current;
        const curRoute = routeRef.current;
        if (!curMap || !curRoute) return;

        if (isNavigatingRef.current) {
          // If in route overview mode during active navigation, re-center between top card and bottom HUD
          const overviewBtn = document.getElementById('nav-route-overview-btn');
          const isOverviewActive = overviewBtn?.classList.contains('text-sky-400');
          if (isOverviewActive) {
            fitNavRouteOverview(curMap, curRoute, activeNavLocationRef.current, 300);
          }
        } else {
          // In idle/preview mode, adjust framing above the route bottom sheet
          fitRouteBounds(curMap, curRoute, isRouteSheetCollapsedRef.current, 350);
        }
      }, 100);
    };

    const ro = new ResizeObserver(handleUIResize);

    const routeSheet = document.getElementById('route-bottom-sheet');
    const navTopCard = document.getElementById('nav-top-card');
    const navBottomHud = document.getElementById('nav-bottom-hud');
    const searchBar = document.getElementById('search-bar-container');

    if (routeSheet) ro.observe(routeSheet);
    if (navTopCard) ro.observe(navTopCard);
    if (navBottomHud) ro.observe(navBottomHud);
    if (searchBar) ro.observe(searchBar);

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      ro.disconnect();
    };
  }, [isNavigating, isRouteSheetCollapsed, route]);

  // 4. Render and update User Location marker with continuous 60fps Turf path interpolation
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    const effectiveSpeed = typeof currentSpeed === 'number' && isNavigating ? currentSpeed : userLocation?.speed;
    updateUserLocationMarker(
      map,
      userMarkerRef,
      userLocation,
      activeNavLocation,
      isNavigating,
      targetHeading,
      effectiveSpeed,
      indexedRoute,
      activeNavRouteDist,
      handleMarkerFrame
    );
  }, [userLocation, activeNavLocation, activeNavRouteDist, indexedRoute, isNavigating, targetHeading, currentSpeed, handleMarkerFrame]);

  // 5. Render and update Destination marker
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    updateDestinationMarker(
      map,
      destMarkerRef,
      destination,
      isNavigating,
      (coords) => onMapClickRef.current?.(coords)
    );
  }, [destination, isNavigating]);

  // 5b. Render and update Overpass explore venue markers
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    updateExploreVenueMarkers(
      map,
      venueMarkersRef,
      explorePlaces,
      selectedVenue?.id ?? null,
      isNavigating,
      hasDestination,
      handleMarkerSelectVenue
    );
  }, [explorePlaces, selectedVenue, isNavigating, hasDestination, handleMarkerSelectVenue]);

  // 5c. Auto-frame Overpass explore results when a new batch loads
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || isNavigating || hasDestination || explorePlaces.length === 0) {
      if (explorePlaces.length === 0) {
        lastExploreBatchKeyRef.current = null;
      }
      return;
    }

    const batchKey = explorePlaces.map((v) => v.id).join('|');
    if (lastExploreBatchKeyRef.current === batchKey) return;
    lastExploreBatchKeyRef.current = batchKey;

    isProgrammaticExploreMoveRef.current = true;
    const t = setTimeout(() => {
      isProgrammaticExploreMoveRef.current = false;
    }, 850);
    fitExploreBounds(map, explorePlaces, !!selectedVenueRef.current, 650);
    return () => clearTimeout(t);
  }, [explorePlaces, isNavigating, hasDestination]);

  // 5d. Focus selected venue pin in unobstructed zone above PlaceDetailsSheet
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !selectedVenue || isNavigating || hasDestination) return;

    isProgrammaticExploreMoveRef.current = true;
    const focusTimer = setTimeout(() => {
      if (mapInstanceRef.current) {
        focusVenueInSafeZone(mapInstanceRef.current, selectedVenue, 450);
      }
    }, 40);
    const unlockTimer = setTimeout(() => {
      isProgrammaticExploreMoveRef.current = false;
    }, 600);

    return () => {
      clearTimeout(focusTimer);
      clearTimeout(unlockTimer);
    };
  }, [selectedVenue?.id, isNavigating, hasDestination]);

  // 6. Navigation Follow Camera Engine (Synchronized to GPS cadence & deduplicated)
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !isNavigating || !isFollowingUser || isRouteOverview) {
      lastFollowCameraKeyRef.current = null;
      return;
    }

    const targetCoord =
      activeNavLocation || (userLocation ? [userLocation.lat, userLocation.lng] : null);
    if (!targetCoord) return;

    // Quantize key (~1.1m pos, 2-deg heading) so tiny parked GPS jitter doesn't trigger endless easeTo repaint loops
    const qHeading = typeof targetHeading === 'number' ? Math.round(targetHeading) : 'null';
    const camKey = `${targetCoord[0].toFixed(5)},${targetCoord[1].toFixed(5)},${qHeading},${standardNavZoom}`;
    if (lastFollowCameraKeyRef.current === camKey) return;
    lastFollowCameraKeyRef.current = camKey;

    followNavigationCamera(
      map,
      targetCoord,
      targetHeading,
      standardNavZoom,
      getMarkerGlideDuration()
    );
  }, [activeNavLocation, isNavigating, isFollowingUser, isRouteOverview, targetHeading, standardNavZoom]);

  // 7. Route Overview Zoom-Out Mode during navigation
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !isNavigating || !route || !isRouteOverview) return;

    const currentLoc = activeNavLocation || (userLocation ? [userLocation.lat, userLocation.lng] : null);
    fitNavRouteOverview(map, route, currentLoc);
  }, [isRouteOverview, isNavigating, route]);

  // 8. Recenter trigger
  useEffect(() => {
    if (recenterTrigger === 0) return;
    const map = mapInstanceRef.current;
    if (!map) return;

    const targetCoord =
      activeNavLocation || (userLocation ? [userLocation.lat, userLocation.lng] : null);
    if (!targetCoord) return;

    recenterMapCamera(map, targetCoord, isNavigating, targetHeading, standardNavZoom);
  }, [recenterTrigger]);

  return (
    <div
      ref={mapContainerRef}
      id="map-container"
      className="absolute top-0 left-0 bg-black cursor-crosshair z-0"
    />
  );
};
