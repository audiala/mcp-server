/**
 * Output schemas for the tools' `structuredContent` (MCP 2025-06-18+).
 * Every result path of a tool — including "not found" and errors — must
 * conform, so each schema is keyed on a `kind` discriminator. Schemas stay
 * open (no additionalProperties: false) so new fields don't break clients.
 */

const nullableString = { type: ["string", "null"] };

const CITY = {
  type: "object",
  description: "The resolved city.",
  properties: {
    name: { type: "string" },
    country: { type: "string" },
    slug: { type: "string" },
    guides_count: { type: ["integer", "null"], description: "Number of audio guides in the city." },
    url: { type: "string", description: "Public audiala.com city page." },
    app_url: { type: "string", description: "Opens the city in the signed-in Audiala web app." },
    image: { ...nullableString, description: "Hero image URL." },
    image_fallbacks: { type: "array", items: { type: "string" }, description: "Images to try if `image` fails." },
    summary: { ...nullableString, description: "Short summary of the city." },
  },
  required: ["name", "country", "url"],
};

const PLACE_REF = {
  type: "object",
  properties: {
    name: { type: "string" },
    url: { type: "string", description: "Public audiala.com page for the place." },
  },
  required: ["name", "url"],
};

const LINKS = {
  type: "object",
  description: "UTM-tagged links into Audiala.",
  properties: {
    download: { type: "string", description: "App download page." },
    app_url: { type: "string", description: "Signed-in Audiala web app." },
    listen_in_app: { type: "string", description: "Deep link to the full guide in the Audiala app." },
  },
};

const NOT_FOUND = {
  kind: { const: "not_found" },
  query: { type: "string" },
  message: { type: "string", description: "Why nothing matched and what to try instead." },
};

export const FIND_CITY_OUTPUT = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["city", "not_found"] },
    query: { type: "string" },
    lang: { type: "string" },
    city: CITY,
    top_places: { type: "array", items: PLACE_REF, description: "Places in the city that have an audio guide, in the order of the audiala.com city page." },
    links: LINKS,
    matches: {
      type: "array",
      description: "Other cities matching the query.",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          country: { type: "string" },
          slug: { type: "string" },
          monuments_count: { type: ["integer", "null"] },
          url: { type: "string" },
          app_url: { type: "string" },
          open_in_app: { type: "string" },
        },
        required: ["name", "url"],
      },
    },
    message: NOT_FOUND.message,
  },
  required: ["kind"],
};

export const AUDIO_GUIDE_OUTPUT = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["place", "place_candidates", "not_found"] },
    query: { type: "string" },
    lang: { type: "string" },
    city: CITY,
    place: {
      type: "object",
      properties: {
        name: { type: "string" },
        slug: { type: "string" },
        url: { type: "string" },
        summary: nullableString,
        image: nullableString,
        image_fallbacks: { type: "array", items: { type: "string" } },
        audio_preview_url: { ...nullableString, description: "45-second narration preview (MP3/M4A)." },
        preview_seconds: { type: ["integer", "null"] },
        lat: { type: ["number", "null"] },
        lng: { type: ["number", "null"] },
        wikidata_id: nullableString,
        app_url: { type: "string" },
      },
      required: ["name", "url"],
    },
    suggestions: {
      type: "array",
      items: PLACE_REF,
      description: "Other places in the city that have a guide, when the place was not found.",
    },
    links: LINKS,
    listen_in_app: { type: "string" },
    note: { type: "string" },
    message: NOT_FOUND.message,
  },
  required: ["kind"],
};

export const PLAN_TRIP_OUTPUT = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["plan", "not_found"] },
    query: { type: "string" },
    lang: { type: "string" },
    city: CITY,
    top_places: { type: "array", items: PLACE_REF, description: "Places in the city that have an audio guide; not an itinerary." },
    links: LINKS,
    recommendation: { type: "string", description: "What each link opens." },
    open_in_app: { type: "string", description: "Opens the city in the Audiala mobile app, where the trip planner starts." },
    message: NOT_FOUND.message,
  },
  required: ["kind"],
};

export const VISIT_INFO_OUTPUT = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["visit_info", "place_candidates", "not_found"] },
    query: { type: "string" },
    lang: { type: "string" },
    city: CITY,
    place: {
      type: "object",
      properties: {
        name: { type: "string" },
        url: { type: "string", description: "Public audiala.com page for the place." },
        wikidata_id: nullableString,
        app_url: { type: "string" },
      },
      required: ["name", "url"],
    },
    visit_info: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["fresh", "unverified"] },
        verified_at: nullableString,
        hours_summary: nullableString,
        closed_days: { type: "array", items: { type: "string" } },
        admission_zero_cost: { type: ["boolean", "null"] },
        admission_tiers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              audience: { type: "string" },
              amount: { type: ["number", "string"] },
              currency: { type: "string" },
            },
          },
        },
        exemptions: { type: "array", items: { type: "string" } },
        time_needed: nullableString,
        active_notices: {
          type: "array",
          items: {
            type: "object",
            properties: {
              state: { type: "string" },
              start: { type: "string" },
              end: { type: "string" },
              label: { type: "string" },
            },
          },
        },
        operator_name: nullableString,
        operator_url: nullableString,
      },
    },
    suggestions: { type: "array", items: PLACE_REF },
    links: LINKS,
    note: { type: "string" },
    message: NOT_FOUND.message,
  },
  required: ["kind"],
};

export const CULTURAL_ROUTES_OUTPUT = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["cultural_routes", "not_found"] },
    query: { type: "string" },
    route_kind: { type: "string" },
    lang: { type: "string" },
    walks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          city: { type: "string" },
          stops: { type: "integer" },
          walk_km: { type: ["number", "null"] },
          url: { type: "string" },
        },
        required: ["title", "url"],
      },
    },
    drives: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          origin: { type: "string" },
          destination: { type: "string" },
          episodes: { type: ["integer", "null"] },
          distance_km: { type: ["number", "null"] },
          url: { type: "string" },
        },
        required: ["title", "url"],
      },
    },
    threads: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          city: { type: "string" },
          places: { type: ["integer", "null"] },
          url: { type: "string" },
        },
        required: ["title", "url"],
      },
    },
    entities: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          landmarks: { type: ["integer", "null"] },
          cities: { type: ["integer", "null"] },
          url: { type: "string" },
        },
        required: ["name", "url"],
      },
    },
    links: LINKS,
    note: { type: "string" },
    message: NOT_FOUND.message,
  },
  required: ["kind"],
};

export const CONTACT_TEAM_OUTPUT = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["contact", "error"] },
    purpose: { type: "string" },
    headline: { type: "string" },
    email: { ...nullableString, description: "Audiala mailbox for this purpose; null for support." },
    intro_template: { type: "string" },
    captured_reply_to: nullableString,
    context: { type: "string" },
    founder_linkedin: { type: "string" },
    mission_url: { type: "string" },
    note: { type: "string" },
    error: { type: "string" },
    hint: { type: "string" },
  },
  required: ["kind"],
};
