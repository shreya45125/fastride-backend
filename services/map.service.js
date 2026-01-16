const axios = require("axios");
const captainModel = require("../models/captain.model");

module.exports.getAddressCoordinate = async (address) => {
  // kept Google fallback if needed
  console.log("========address (google)====", address);
  const apiKey = process.env.GOOGLE_MAPS_API;
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
    address
  )}&key=${apiKey}`;

  try {
    const response = await axios.get(url);
    if (response.data && response.data.status === "OK" && response.data.results.length) {
      const location = response.data.results[0].geometry.location;
      return { ltd: location.lat, lng: location.lng };
    } else {
      throw new Error("Unable to fetch coordinates from Google Geocode");
    }
  } catch (error) {
    console.error("getAddressCoordinate error:", error.message || error);
    throw error;
  }
};

module.exports.getAddressCoordinateFromMapBox = async (address) => {
  console.log("========address (mapbox)====", address);
  const apiKey = process.env.MAPBOX_MAPS_API;
  const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(
    address
  )}.json?access_token=${apiKey}&limit=1&autocomplete=false&country=IN`;

  try {
    const response = await axios.get(url);
    // Mapbox successful HTTP request still needs us to verify features
    const features = response.data && response.data.features;
    if (Array.isArray(features) && features.length > 0) {
      const center = features[0].center; // [lng, lat]
      if (!center || center.length < 2) throw new Error("Invalid center in mapbox response");
      console.log("====location from mapbox===", center);
      return { ltd: center[1], lng: center[0] };
    } else {
      // no features found
      throw new Error("No geocoding result from Mapbox");
    }
  } catch (error) {
    console.error("getAddressCoordinateFromMapBox error:", error.message || error);
    throw error;
  }
};

/**
 * Use Mapbox Matrix API: first geocode both addresses, then call matrix.
 * Returns { distanceMeters, durationSeconds, raw } where raw is the matrix response.
 */
module.exports.getDistanceTimeFromMapBox = async (origin, destination) => {
  if (!origin || !destination) {
    throw new Error("Origin and destination are required");
  }

  try {
    // 1. Geocode both addresses (Mapbox forward geocoding)
    const [originCoordinates, destCoordinates] = await Promise.all([
      module.exports.getAddressCoordinateFromMapBox(origin),
      module.exports.getAddressCoordinateFromMapBox(destination),
    ]);

    const coordsStr = `${originCoordinates.lng},${originCoordinates.ltd};${destCoordinates.lng},${destCoordinates.ltd}`;
    const apiKey = process.env.MAPBOX_MAPS_API;

    // 2. Matrix API (free plan gives ONLY durations)
    const matrixUrl = `https://api.mapbox.com/directions-matrix/v1/mapbox/driving/${coordsStr}?access_token=${apiKey}`;
    const matrixRes = await axios.get(matrixUrl);
    const matrixData = matrixRes.data;

    if (!matrixData || !Array.isArray(matrixData.durations)) {
      throw new Error("Invalid Matrix API response");
    }

    const durationSeconds = matrixData.durations?.[0]?.[1];

    if (durationSeconds === null || durationSeconds === undefined) {
      throw new Error("Route unreachable");
    }

    // 3. Distance - Matrix does NOT give distance on free plans → use Directions API
    let distanceMeters = matrixData.distances?.[0]?.[1] ?? null;
    let directionsRaw = null;

    if (distanceMeters === null) {
      const directionsUrl = `https://api.mapbox.com/directions/v5/mapbox/driving/${coordsStr}?geometries=geojson&overview=full&access_token=${apiKey}`;
      const directionsRes = await axios.get(directionsUrl);
      const route = directionsRes.data?.routes?.[0];

      if (!route) {
        throw new Error("Directions API returned no route");
      }

      distanceMeters = route.distance; // meters
      directionsRaw = directionsRes.data;
    }

    // 4. Convert to Google-style format
    const distanceKm = (distanceMeters / 1000).toFixed(1); // e.g. "617.0"
    const durationMinutes = Math.round(durationSeconds / 60);
    const hours = Math.floor(durationMinutes / 60);
    const mins = durationMinutes % 60;

    const durationText =
      hours > 0 ? `${hours} hours ${mins} mins` : `${mins} mins`;

    return {
      status: "OK",
      distance: {
        text: `${distanceKm} km`,
        value: distanceMeters,
      },
      duration: {
        text: durationText,
        value: durationSeconds,
      },
      raw: {
        matrix: matrixData,
        directions: directionsRaw,
      },
    };
  } catch (err) {
    console.error("getDistanceTimeFromMapBox error:", err.message);
    throw err;
  }
};

/**
 * Top-level function: try Mapbox first, fall back to Google if desired.
 */
module.exports.getDistanceTime = async (origin, destination) => {
  if (!origin || !destination) {
    throw new Error("Origin and destination are required");
  }

  try {
    // prefer Mapbox
    const mapboxResult = await module.exports.getDistanceTimeFromMapBox(origin, destination);
    // convert to Google-like element shape if you need compatibility
    return {
      status: "OK",
      distance: { text: `${(mapboxResult.distanceMeters / 1000).toFixed(1)} km`, value: mapboxResult.distanceMeters },
      duration: { text: `${Math.round(mapboxResult.durationSeconds / 60)} mins`, value: mapboxResult.durationSeconds },
      raw: mapboxResult.raw,
    };
  } catch (mapboxErr) {
    console.warn("Mapbox failed, falling back to Google Distance Matrix:", mapboxErr.message || mapboxErr);
    // fallback to Google Distance Matrix if you still have API key / quota
    try {
      const apiKey = process.env.GOOGLE_MAPS_API;
      const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${encodeURIComponent(
        origin
      )}&destinations=${encodeURIComponent(destination)}&key=${apiKey}`;

      const response = await axios.get(url);
      if (response.data && response.data.status === "OK") {
        const elem = response.data.rows[0]?.elements[0];
        if (!elem || elem.status === "ZERO_RESULTS") throw new Error("No routes found (Google)");
        return elem;
      } else {
        throw new Error("Google Distance Matrix error");
      }
    } catch (googleErr) {
      console.error("Google fallback also failed:", googleErr.message || googleErr);
      throw googleErr; // bubble up
    }
  }
};

module.exports.getAutoCompleteSuggestions = async (input) => {
  if (!input) {
    throw new Error("query is required");
  }

  const apiKey = process.env.GOOGLE_MAPS_API;
  const url = `https://maps.googleapis.com/maps/api/place/autocomplete/json?input=${encodeURIComponent(
    input
  )}&key=${apiKey}`;

  try {
    const response = await axios.get(url);
    if (response.data && response.data.status === "OK") {
      return response.data.predictions.map((prediction) => prediction.description).filter(Boolean);
    } else {
      throw new Error("Unable to fetch suggestions");
    }
  } catch (err) {
    console.log("getAutoCompleteSuggestions error:", err.message || err);
    throw err;
  }
};

module.exports.getCaptainsInTheRadius = async (ltd, lng, radius, vehicleType) => {
  // radius in km
  try {
    const captains = await captainModel.find({
      location: {
        $geoWithin: {
          $centerSphere: [[lng, ltd], radius / 6371],
        },
      },
      "vehicle.type": vehicleType,
    });
    return captains;
  } catch (error) {
    throw new Error("Error in getting captain in radius: " + error.message);
  }
};
