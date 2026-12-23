require("dotenv").config();
const crypto = require("node:crypto");

// Hashing gives equal lengths, which timingSafeEqual needs
const digest = (value) => crypto.createHash("sha256").update(value).digest();

const authMiddleware = (req, res, next) => {
  const apiKey = process.env.DOCKWATCH_API_KEY || "dockwatch";
  const providedKey = req.headers["x-api-key"] || req.query.apikey;

  if (typeof providedKey !== "string" || !crypto.timingSafeEqual(digest(providedKey), digest(apiKey))) {
    return res.status(401).json({
      code: 401,
      error: "Invalid apikey",
    });
  }
  next();
};

module.exports = authMiddleware;
