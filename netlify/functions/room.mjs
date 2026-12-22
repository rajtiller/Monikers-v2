// Netlify Function behind /api/room. Rooms are kept in Netlify Blobs,
// which needs no setup: it is available to every deployed Netlify site.
import { getStore } from "@netlify/blobs";
import { handle } from "../lib/rooms.mjs";

export default async (req) => handle(req, getStore({ name: "monikers-rooms", consistency: "strong" }));

export const config = { path: "/api/room" };
