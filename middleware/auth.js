require("dotenv").config();
const crypto = require("node:crypto");

// Compares in constant time; only the length of the key can be learned
const sameKey = (provided, expected) => {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const authMiddleware = (req, res, next) => {
  const apiKey = process.env.DOCKWATCH_API_KEY || "dockwatch";
  const providedKey = req.headers["x-api-key"] || req.query.apikey;

  if (typeof providedKey !== "string" || !sameKey(providedKey, apiKey)) {
    return res.status(401).json({
      code: 401,
      error: "Invalid apikey",
    });
  }
  next();
};

module.exports = authMiddleware;
