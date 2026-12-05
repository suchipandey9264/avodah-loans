// `npm run dev`: development mode (the only mode where OTP_DEMO=true is allowed), then the normal server.
process.env.NODE_ENV ??= "development";
await import("./server.js");
