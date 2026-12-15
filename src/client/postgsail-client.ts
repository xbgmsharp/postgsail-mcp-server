export class AuthError extends Error {
  status: number;
  constructor(status: number) {
    super(`Authentication failed: HTTP ${status}`);
    this.name = "AuthError";
    this.status = status;
  }
}

const stayTypeToId: Record<string, number> = {
  All: -1, // Use -1 or omit to fetch all types
  Unknown: 1,
  Anchor: 2,
  Dock: 4,
  "Mooring Buoy": 3,
};

export type ViewResult = {
  data: any;
  totalCount: number | null;
  range: string | null;
};

// PostgSail API Client
class PostgSailClient {
  private baseURL: string;
  private token?: string;
  private cachedPublicVessel: string | null | undefined = undefined;

  constructor(baseURL: string) {
    if (!baseURL) {
      throw new Error("PostgSailClient requires a baseURL");
    }
    this.baseURL = baseURL.endsWith("/") ? baseURL : baseURL + "/";
  }

  /**
   * For view/table endpoints — returns { data, totalCount, range } for JSON,
   * or a raw string for non-JSON content (XML, text).
   */
  private async request(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<ViewResult | string> {
    const url = `${this.baseURL}${endpoint}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "postgsail.mcp v0.0.9",
      ...(options.headers as Record<string, string>),
    };

    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }

    if (process.env.NODE_ENV === "development") {
      console.log(`[PostgSailClient] → ${options.method ?? "GET"} ${url}`);
    }
    try {
      const response = await fetch(url, { ...options, headers });

      if (process.env.NODE_ENV === "development") {
        console.log(`[PostgSailClient] ← ${response.status} ${response.statusText} (${url})`);
      }

      if (response.status === 401 || response.status === 403) {
        throw new AuthError(response.status);
      }

      if (!response.ok) {
        throw new Error(
          `API request failed: ${response.status} ${response.statusText}`
        );
      }

      // Extract total count from Content-Range header (format: "0-49/200")
      const contentRange = response.headers.get("Content-Range");
      let totalCount: number | null = null;
      if (contentRange) {
        const match = contentRange.match(/\/(\d+|\*)$/);
        if (match && match[1] !== "*") {
          totalCount = parseInt(match[1], 10);
        }
      }

      const contentType = response.headers.get("content-type");
      if (contentType?.includes("application/json")) {
        const data = await response.json();
        return { data, totalCount, range: contentRange };
      }
      return await response.text();
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new Error(
        `Request to ${endpoint} failed: ${error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  /**
   * For RPC functions that return a single JSON object (not a paginated list).
   * Returns raw parsed JSON or text — no pagination wrapper.
   */
  private async requestRPC(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<any> {
    const url = `${this.baseURL}${endpoint}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "postgsail.mcp v0.0.9",
      ...(options.headers as Record<string, string>),
    };

    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }

    if (process.env.NODE_ENV === "development") {
      console.log(`[PostgSailClient] → ${options.method ?? "GET"} ${url}`);
    }
    try {
      const response = await fetch(url, { ...options, headers });

      if (process.env.NODE_ENV === "development") {
        console.log(`[PostgSailClient] ← ${response.status} ${response.statusText} (${url})`);
      }

      if (response.status === 401 || response.status === 403) {
        throw new AuthError(response.status);
      }

      if (!response.ok) {
        throw new Error(
          `API request failed: ${response.status} ${response.statusText}`
        );
      }

      const contentType = response.headers.get("content-type");
      if (contentType?.includes("application/json")) {
        return await response.json();
      }
      return await response.text();
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new Error(
        `Request to ${endpoint} failed: ${error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  setToken(value: string) {
    this.token = value;
  }

  // Auth methods
  async login(email: string, password: string) {
    return this.requestRPC("rpc/login", {
      method: "POST",
      body: JSON.stringify({ email: email, pass: password }),
    });
  }

  // Sailor methods
  async getContext() {
    return this.requestRPC("rpc/mcp_user_context_fn");
  }

  // Vessel methods
  async getVessels() {
    return this.request("vessels_view");
  }

  async getVessel() {
    return this.request("vessel_view");
  }

  async getVesselActivity() {
    return this.requestRPC("rpc/vessel_activity_fn");
  }

  // Vessel Mapping SignalK
  async getVesselMapping() {
    return this.request("metadata?select=configuration,available_keys");
  }

  async getVesselPolar() {
    return this.request("metadata?select=polar:user_data->>polar,polar_updated_at:user_data->>polar_updated_at");
  }

  // Logs methods
  async getLogs({
    start_date,
    end_date,
    distance,
    duration,
    tags,
    limit = 10,
    offset = 0,
  }: {
    start_date?: string;
    end_date?: string;
    distance?: number;
    duration?: number;
    tags?: string[];
    limit?: number;
    offset?: number;
  } = {}) {
    let query = `logs_view?limit=${limit}&offset=${offset}`;

    const filters = [];

    if (start_date) filters.push(`started=gte.${start_date}`);
    if (end_date) filters.push(`ended=lte.${end_date}`);
    if (distance) filters.push(`distance=gte.${distance}`);
    if (duration) filters.push(`duration=gte.PT${duration}H`);
    if (tags && tags.length > 0)
      filters.push(`tags=cs.[${JSON.stringify(tags)}]`);

    if (filters.length > 0) {
      query += `&${filters.join("&")}`;
    }
    return this.request(query, {
      headers: { Prefer: "count=exact" },
    });
  }

  async getLastLog() {
    return this.request(`log_view?limit=1`);
  }

  async getLog(id: string) {
    return this.request(`log_view?id=eq.${id}`);
  }

  async getLogsMap(page = 1) {
    const limit = 100;
    const offset = (page - 1) * limit;
    return this.request(
      `logs_geojson_view?select=geojson&geojson=not.is.null&order=starttimestamp.desc&limit=${limit}&offset=${offset}`,
      {
        headers: { Prefer: "count=exact" },
      }
    );
  }

  async exportLogGPX(logId: string) {
    return this.request("rpc/export_logbook_gpx_trip_fn", {
      method: "POST",
      headers: { Accept: "text/xml" },
      body: JSON.stringify({ _id: logId }),
    });
  }

  async exportLogGeoJSON(logId: string) {
    return this.request("rpc/export_logbook_geojson_trip_fn", {
      method: "POST",
      body: JSON.stringify({ _id: logId }),
    });
  }

  async exportLogKML(logId: string) {
    return this.request("rpc/export_logbook_kml_trip_fn", {
      method: "POST",
      headers: { Accept: "text/xml" },
      body: JSON.stringify({ _id: logId }),
    });
  }

  // Moorages methods
  async getMoorages({
    default_stay_type = "All",
    limit = 10,
    offset = 0,
  }: {
    default_stay_type?: string;
    limit?: number;
    offset?: number;
  } = {}) {
    let query = `moorages_view?limit=${limit}&offset=${offset}`;

    const stayTypeId = stayTypeToId[default_stay_type];
    if (stayTypeId !== undefined && stayTypeId !== -1) {
      query += `&default_stay_id=eq.${stayTypeId}`;
    }

    return this.request(query, {
      headers: { Prefer: "count=exact" },
    });
  }

  async getMoorage(id: string) {
    return this.request(`moorage_view?id=eq.${id}`);
  }

  async getMooragesMap(page = 1) {
    const limit = 100;
    const offset = (page - 1) * limit;
    return this.request(
      `moorages_geojson_view?select=geojson&geojson=not.is.null&limit=${limit}&offset=${offset}`,
      {
        headers: { Prefer: "count=exact" },
      }
    );
  }

  async getMoorageStays(id: string) {
    return this.request(`moorages_stays_view?id=eq.${id}`);
  }

  async getMoorageArrivalsDepartures(id: string) {
    return this.request(
      `logs_view?or=(_from_moorage_id.eq.${id},_to_moorage_id.eq.${id})`
    );
  }

  // Stays methods
  async getStays({
    arrived,
    departed,
    stay_type = "All",
    duration,
    limit = 10,
    offset = 0,
  }: {
    arrived?: string;
    departed?: string;
    stay_type?: string;
    duration?: number;
    limit?: number;
    offset?: number;
  } = {}) {
    let query = `stays_view?limit=${limit}&offset=${offset}`;

    const filters = [];

    if (arrived) filters.push(`arrived=gte.${arrived}`);
    if (departed) filters.push(`departed=lte.${departed}`);
    if (duration) filters.push(`duration=gte.PT${duration}H`);

    const stayTypeId = stayTypeToId[stay_type];
    if (stayTypeId !== undefined && stayTypeId !== -1) {
      filters.push(`stayed_at_id=eq.${stayTypeId}`);
    }

    if (filters.length > 0) {
      query += `&${filters.join("&")}`;
    }

    return this.request(query, {
      headers: { Prefer: "count=exact" },
    });
  }

  async getStay(id: string) {
    return this.request(`stay_view?id=eq.${id}`);
  }

  async getStaysMap(page = 1) {
    const limit = 100;
    const offset = (page - 1) * limit;
    return this.request(
      `stays_geojson_view?select=geojson&geojson=not.is.null&limit=${limit}&offset=${offset}`,
      {
        headers: { Prefer: "count=exact" },
      }
    );
  }

  // Monitoring methods
  async getMonitoring() {
    return this.request("monitoring_view");
  }

  async getMonitoringLive() {
    return this.request("monitoring_live");
  }

  async getMonitoringHistory(payload: any) {
    return this.request("rpc/monitoring_history_fn", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  // Stats methods
  async getStats(payload: any) {
    return this.request("rpc/stats_fn", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async getLogsByMonth() {
    return this.request("rpc/graph_logs_by_month_fn");
  }

  async getLogsByWeek() {
    return this.request("rpc/graph_logs_by_week_fn");
  }

  async getLogsByDay() {
    return this.request("rpc/graph_logs_by_day_fn");
  }

  // Event logs
  async getEventLogs() {
    return this.request("eventlogs_view");
  }

  // Badges
  async getBadges() {
    return this.request("rpc/badges_fn");
  }

  // User profile
  async getProfile() {
    return this.requestRPC("rpc/profile_fn");
  }

  async getPublicVessel(): Promise<string | null> {
    if (this.cachedPublicVessel !== undefined) return this.cachedPublicVessel;
    try {
      const data = await this.getProfile();
      this.cachedPublicVessel = data?.profile?.preferences?.public_vessel ?? null;
    } catch {
      this.cachedPublicVessel = null;
    }
    return this.cachedPublicVessel ?? null;
  }

  // Timelapse
  async getTimelapse(payload: any) {
    return this.request(`rpc/export_logbooks_geojson_linestring_trips_fn?`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async getTimelapseTrips(payload: string) {
    return this.request(
      `rpc/export_logbooks_geojson_point_trips_fn?${payload}`
    );
  }

  // =========================================================================
  // COMMUNITY DATA — sailors who opted into public sharing
  // =========================================================================

  async getSailRecommendation({
    tws_kn,
    twd_deg,
    target_bearing_deg,
  }: {
    tws_kn: number;
    twd_deg: number;
    target_bearing_deg?: number;
  }) {
    return this.request("rpc/mcp_sail_recommendation_fn", {
      method: "POST",
      body: JSON.stringify({
        _tws_kn: tws_kn,
        _twd_deg: twd_deg,
        // omit when not provided — SQL returns generic Beaufort advice only
        ...(target_bearing_deg !== undefined && { _target_bearing_deg: target_bearing_deg }),
      }),
    });
  }

  async getEngineHours() {
    return this.request("rpc/mcp_engine_hours_fn", {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  // ---------------------------------------------------------------------------
  // Community — sailors who opted into public sharing
  // ---------------------------------------------------------------------------

  /** mcp_community_routes_fn — passages between two areas (PostGIS radius) */
  async findCommunityRoutes({
    from_lat,
    from_lng,
    to_lat,
    to_lng,
    radius_nm = 30,
    limit = 10,
  }: {
    from_lat: number;
    from_lng: number;
    to_lat: number;
    to_lng: number;
    radius_nm?: number;
    limit?: number;
  }) {
    return this.request("rpc/mcp_community_routes_fn", {
      method: "POST",
      body: JSON.stringify({
        _from_lat:  from_lat,
        _from_lng:  from_lng,
        _to_lat:    to_lat,
        _to_lng:    to_lng,
        _radius_nm: radius_nm,
        _limit:     limit,
      }),
    });
  }

  /** mcp_community_moorages_fn — anchorages near a position */
  async findAnchoragesNear({
    lat,
    lng,
    radius_nm = 20,
    stay_type,
  }: {
    lat: number;
    lng: number;
    radius_nm?: number;
    stay_type?: string; // "Anchor" | "Dock" | "Mooring Buoy" | undefined = all
  }) {
    return this.request("rpc/mcp_community_moorages_fn", {
      method: "POST",
      body: JSON.stringify({
        _lat: lat,
        _lng: lng,
        _radius_nm: radius_nm,
        // omit _stay_type entirely when not provided — SQL DEFAULT NULL returns all types
        ...(stay_type !== undefined && { _stay_type: stay_type }),
      }),
    });
  }

  /** mcp_community_moorages_reachable_fn — polar-aware reachability */
  async getReachableMoorages({
    lat,
    lng,
    max_hours = 3,
    wind_tws_kn,
    wind_twd_deg,
    tacking_ok = true,
    stay_type,
    radius_nm,
  }: {
    lat: number;
    lng: number;
    max_hours?: number;
    wind_tws_kn?: number;
    wind_twd_deg?: number;
    tacking_ok?: boolean;
    stay_type?: string;
    radius_nm?: number;
  }) {
    return this.request("rpc/mcp_community_moorages_reachable_fn", {
      method: "POST",
      body: JSON.stringify({
        _lat:        lat,
        _lng:        lng,
        _max_hours:  max_hours,
        _tacking_ok: tacking_ok,
        ...(wind_tws_kn  !== undefined && { _wind_tws_kn:  wind_tws_kn }),
        ...(wind_twd_deg !== undefined && { _wind_twd_deg: wind_twd_deg }),
        ...(stay_type    !== undefined && { _stay_type:    stay_type }),
        ...(radius_nm    !== undefined && { _radius_nm:    radius_nm }),
      }),
    });
  }

  /** mcp_community_area_stats_fn — wind/conditions stats for an area */
  async getAreaStats({
    lat,
    lng,
    radius_nm = 50,
    months,
  }: {
    lat: number;
    lng: number;
    radius_nm?: number;
    months?: number[];
  }) {
    return this.request("rpc/mcp_community_area_stats_fn", {
      method: "POST",
      body: JSON.stringify({
        _lat:       lat,
        _lng:       lng,
        _radius_nm: radius_nm,
        ...(months !== undefined && { _months: months }),
      }),
    });
  }
 
  // =========================================================================
  // FRIENDS / FLEET
  // =========================================================================

  /** friends_view — unified AIS + PostgSail friends with live positions */
  async getFriends({
    state,
    source,
    limit = 50,
    offset = 0,
  }: {
    state?: "visible" | "pending" | "unavailable";
    source?: "ais" | "postgsail";
    limit?: number;
    offset?: number;
  } = {}) {
    const filters: string[] = [];
    if (state) filters.push(`state=eq.${state}`);
    if (source) filters.push(`source=eq.${source}`);
    const qs = filters.length ? `&${filters.join("&")}` : "";
    return this.request(`friends_view?limit=${limit}&offset=${offset}${qs}`, {
      headers: { Prefer: "count=exact" },
    });
  }

  /** followers_view — vessels following the current vessel */
  async getFollowers({
    limit = 50,
    offset = 0,
  }: {
    limit?: number;
    offset?: number;
  } = {}) {
    return this.request(`followers_view?limit=${limit}&offset=${offset}`, {
      headers: { Prefer: "count=exact" },
    });
  }

  /** mcp_community_hotspots_fn — trips that transited a waypoint/strait */
  async getHotspots({
    waypoint_h3,
    k = 1,
  }: {
    waypoint_h3: string;
    k?: number;
  }) {
    return this.request("rpc/mcp_community_hotspots_fn", {
      method: "POST",
      body: JSON.stringify({ _waypoint_h3: waypoint_h3, _k: k }),
    });
  }
}

export default PostgSailClient;
