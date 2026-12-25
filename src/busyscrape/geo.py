"""Pure-Python geospatial helpers: GeoJSON zone loading, point-in-polygon, and Haversine distance."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any


def point_in_ring(lon: float, lat: float, ring: list[list[float]]) -> bool:
    """Ray-casting point-in-ring check for a closed ``[lon, lat]`` ring."""
    if len(ring) < 3:
        return False
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > lat) != (yj > lat)) and (
            lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-15) + xi
        ):
            inside = not inside
        j = i
    return inside


def point_in_polygon(lon: float, lat: float, coords: list[list[list[float]]]) -> bool:
    """Check if ``(lon, lat)`` lies inside a GeoJSON Polygon (outer ring minus holes)."""
    if not coords or not point_in_ring(lon, lat, coords[0]):
        return False
    for hole in coords[1:]:
        if point_in_ring(lon, lat, hole):
            return False
    return True


def haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in meters between two WGS84 coordinates."""
    r = 6_371_000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2.0) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


@dataclass(frozen=True)
class ZoneFeature:
    """Single neighborhood polygon feature."""

    name: str
    slug: str
    polygons: list[list[list[list[float]]]]
    bbox: tuple[float, float, float, float]

    def contains(self, lat: float, lon: float) -> bool:
        min_lon, min_lat, max_lon, max_lat = self.bbox
        if not (min_lon <= lon <= max_lon and min_lat <= lat <= max_lat):
            return False
        return any(point_in_polygon(lon, lat, poly) for poly in self.polygons)


class ZoneCollection:
    """Collection of Riga neighborhood polygons with fast outer bounding box."""

    def __init__(self, features: list[ZoneFeature]) -> None:
        self.features = features
        all_lons = [f.bbox[0] for f in features] + [f.bbox[2] for f in features]
        all_lats = [f.bbox[1] for f in features] + [f.bbox[3] for f in features]
        self.bbox: tuple[float, float, float, float] = (
            min(all_lons) if all_lons else 0.0,
            min(all_lats) if all_lats else 0.0,
            max(all_lons) if all_lons else 0.0,
            max(all_lats) if all_lats else 0.0,
        )

    @classmethod
    def from_geojson(cls, path: str) -> ZoneCollection:
        """Load neighborhood polygons from a GeoJSON FeatureCollection."""
        data: dict[str, Any] = json.loads(Path(path).read_text(encoding="utf-8"))
        features: list[ZoneFeature] = []
        for feat in data.get("features", []):
            props = feat.get("properties") or {}
            geom = feat.get("geometry") or {}
            gtype = geom.get("type")
            coords = geom.get("coordinates") or []
            if gtype == "Polygon":
                polys = [coords]
            elif gtype == "MultiPolygon":
                polys = coords
            else:
                continue
            pts = [pt for poly in polys for ring in poly for pt in ring]
            if not pts:
                continue
            lons = [p[0] for p in pts]
            lats = [p[1] for p in pts]
            name = str(props.get("name") or props.get("slug") or "Unknown")
            slug = str(props.get("slug") or name.lower())
            features.append(
                ZoneFeature(
                    name=name,
                    slug=slug,
                    polygons=polys,
                    bbox=(min(lons), min(lats), max(lons), max(lats)),
                )
            )
        return cls(features)

    def find_neighborhood(self, lat: float, lon: float) -> str | None:
        """Return the neighborhood name containing ``(lat, lon)``, or ``None`` if outside."""
        min_lon, min_lat, max_lon, max_lat = self.bbox
        if not (min_lon <= lon <= max_lon and min_lat <= lat <= max_lat):
            return None
        for feat in self.features:
            if feat.contains(lat, lon):
                return feat.name
        return None
