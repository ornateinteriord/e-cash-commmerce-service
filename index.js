// Polyfill SlowBuffer for Node 24+ (used by buffer-equal-constant-time via jsonwebtoken/firebase-admin)
const bufferMod = require("buffer");
if (!bufferMod.SlowBuffer) {
  bufferMod.SlowBuffer = bufferMod.Buffer;
}

// ====================== Imports ======================
const express = require("express");
const http = require("http");
const zlib = require("zlib");
const { Server } = require("socket.io");
const cors = require("cors");
require("dotenv").config();
const ImageKit = require("imagekit");
require("./models/db"); // Your Mongo DB connection file

// ====================== Routes ======================
const AuthRoutes = require("./routes/AuthRoutes");
const UserRoutes = require("./routes/UserRoutes");
const AdminRoutes = require("./routes/AdminRoute");
const PaymentRoutes = require("./routes/PaymentRoutes");
const KYCRoutes = require("./routes/KYCRoutes");
const CronRoutes = require("./routes/CronRoutes");
const AddOnPackageRoutes = require("./routes/AddOnPackageRoutes");
const ChatRoutes = require("./routes/ChatRoutes");

// BANKING ROUTES
const ReceiptsRoutes = require("./routes/ReceiptsRoute");
const PaymentsRoutes = require("./routes/PaymentsRoute");
const CashTransactionRoutes = require("./routes/CashTransactionRoute");

// 🔐 CASHFREE WEBHOOK CONTROLLER
const { handleWebhook } = require("./controllers/Payments/CashfreeController");
const connectDB = require("./models/db");
const { initCronJobs } = require("./cron/cron");

const app = express();
const server = http.createServer(app);

// ======================================================
//        🛡️ CORS CONFIG (Placed First for Preflight)
// ======================================================
const allowedOrigins = [
  process.env.FRONTEND_URL,
  "https://vendor.eshopy.biz",
  "https://eshopy.biz",
  "https://www.eshopy.biz",
  "https://admin.eshopy.biz",
  "https://BMS-worl-club.vercel.app",
  "https://www.BMSworld.club",
  "https://BMSworld.club",
  "https://blusky-microservices-ui.vercel.app",
  "https://bluskymicro01ui.vercel.app",
  "https://e-cash.in",
  "https://www.e-cash.in",
  "https://www.bluskymicroservices.com",
  "https://uwcplus.com",
  "https://www.uwcplus.com"
].filter(Boolean).map(o => o.replace(/\/$/, ""));

const isOriginAllowed = (origin) => {
  if (!origin) return true; // Postman / server-to-server / curl
  const cleanOrigin = origin.replace(/\/$/, "");
  const isLocalhost = /^http:\/\/localhost:\d+$/i.test(origin);
  const isNgrok = origin.toLowerCase().includes("ngrok");
  const isEshopy = /^https?:\/\/(.*\.)?eshopy\.biz$/i.test(cleanOrigin);
  const isUwcplus = /^https?:\/\/(.*\.)?uwcplus\.[a-z]+$/i.test(cleanOrigin);
  const isBmsworld = /^https?:\/\/(.*\.)?bmsworld\.club$/i.test(cleanOrigin);
  const isEcash = /^https?:\/\/(.*\.)?e-cash\.in$/i.test(cleanOrigin);
  const isBlusky = /^https?:\/\/(.*\.)?bluskymicroservices\.com$/i.test(cleanOrigin);
  const isVercel = cleanOrigin.endsWith(".vercel.app");

  return (
    isLocalhost ||
    isNgrok ||
    isEshopy ||
    isUwcplus ||
    isBmsworld ||
    isEcash ||
    isBlusky ||
    isVercel ||
    allowedOrigins.includes(cleanOrigin) ||
    allowedOrigins.includes(origin)
  );
};

// Immediate preflight & dynamic CORS headers middleware
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isOriginAllowed(origin)) {
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
    }
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, PATCH, OPTIONS"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Accept, X-Requested-With, Origin, ngrok-skip-browser-warning, X-CSRF-Token, X-Api-Version"
    );
  }
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  next();
});

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    console.warn(`⚠️ CORS blocked for origin: ${origin}`);
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "Accept",
    "X-Requested-With",
    "Origin",
    "ngrok-skip-browser-warning",
    "X-CSRF-Token",
    "X-Api-Version"
  ],
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

app.use(async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (error) {
    console.error('❌ Database Connection Error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Database connection failed. Please try again.'
    });
  }
});

// ======================================================
//        🔌 SOCKET.IO SETUP
// ======================================================
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`WebSocket CORS BLOCKED: ${origin}`));
    },
    credentials: true
  }
});

const activeUsers = new Map();
app.set("io", io);
app.set("activeUsers", activeUsers);

io.on("connection", (socket) => {
  console.log("🟢 User connected to WebSocket:", socket.id);

  const userId = socket.handshake.query?.userId;
  if (userId && userId !== "undefined") {
    if (!activeUsers.has(userId)) {
      activeUsers.set(userId, new Set());
    }
    activeUsers.get(userId).add(socket.id);
  }

  socket.on("joinRoom", ({ roomId }) => {
    socket.join(roomId);
    console.log(`📡 Socket ${socket.id} joined room ${roomId}`);
  });

  socket.on("typing", ({ roomId, isTyping }) => {
    socket.to(roomId).emit("userTyping", { userId: socket.id, isTyping });
  });

  socket.on("markAsRead", ({ roomId, messageIds }) => {
    socket.to(roomId).emit("messagesRead", { messageIds });
  });

  socket.on("disconnect", () => {
    console.log("🔴 User disconnected from WebSocket:", socket.id);
    if (userId && activeUsers.has(userId)) {
      activeUsers.get(userId).delete(socket.id);
      if (activeUsers.get(userId).size === 0) {
        activeUsers.delete(userId);
      }
    }
  });
});

// ======================================================
// ⚠️ IMPORTANT: RAW BODY FOR CASHFREE WEBHOOK
// ======================================================
app.use("/webhook/cashfree", express.raw({ type: "*/*" }));

// ======================================================
//        📦 BODY PARSER (normal APIs)
// ======================================================
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "5mb" }));

// Lightweight gzip response compression for JSON/text payloads (> 1KB)
app.use((req, res, next) => {
  const acceptEncoding = String(req.headers["accept-encoding"] || "");
  if (!/\bgzip\b/i.test(acceptEncoding)) return next();

  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (res.headersSent || res.getHeader("Content-Encoding") || body === undefined) {
      return origJson(body);
    }
    const jsonStr = JSON.stringify(body);
    if (typeof jsonStr !== "string") {
      return origJson(body);
    }
    const payload = Buffer.from(jsonStr);
    if (payload.length < 1024) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.send(payload);
    }
    return zlib.gzip(payload, (err, compressed) => {
      if (err) return origJson(body);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      res.setHeader("Content-Length", compressed.length);
      return res.end(compressed);
    });
  };
  return next();
});

// ======================================================
// 💳 CASHFREE WEBHOOK ROUTE (must come AFTER raw body)
// ======================================================
app.post("/webhook/cashfree", handleWebhook);

// ======================================================
//    📷 ImageKit Configuration (Optional but Secure)
// ======================================================
let imagekit = null;

if (
  process.env.IMAGEKIT_PUBLIC_KEY &&
  process.env.IMAGEKIT_PRIVATE_KEY &&
  process.env.IMAGEKIT_URL_ENDPOINT
) {
  imagekit = new ImageKit({
    publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
    privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
    urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINT,
  });
  console.log("🖼️ ImageKit initialized");
} else {
  console.warn("⚠️ ImageKit not initialized (missing .env values)");
}

app.get("/image-kit-auth", (_req, res) => {
  if (imagekit) {
    return res.send(imagekit.getAuthenticationParameters());
  }
  return res.status(500).json({ error: "ImageKit not configured" });
});

// ======================================================
//        📌 API ROUTES
// ======================================================
app.use("/auth", AuthRoutes);
app.use("/user", UserRoutes);
app.use("/admin", AdminRoutes);
app.use("/payments", PaymentRoutes);
app.use("/kyc", KYCRoutes);
app.use("/api/cron", CronRoutes);
app.use("/api/packages/addon", AddOnPackageRoutes);
app.use("/chat", ChatRoutes);

// BANKING API MOUNTS
app.use("/banking", ReceiptsRoutes);
app.use("/banking", PaymentsRoutes);
app.use("/banking/cash-transactions", CashTransactionRoutes);

// ======================================================
//        🏠 HOME
// ======================================================
app.get("/", (req, res) => {
  res.send(`🚀 ${process.env.PROJECT_NAME || "MSCS Server"} Running Securely`);
});

// ======================================================
//        🚀 Start Server
// ======================================================
const PORT = process.env.PORT || 5051;

const startServer = async () => {
  try {
    await connectDB();
    console.log("✅ MongoDB connected");

    server.listen(PORT, "0.0.0.0", () => {
      console.log(`🌍 Server running on port ${PORT}`);
      console.log("🔔 Cashfree webhook ready");
      console.log("💬 WebSocket server ready");

      // Initialize Cron Jobs (Only for Local/VPS, Vercel uses Crons field)
      if (process.env.VERCEL !== "1") {
        initCronJobs();
      }
    });

  } catch (error) {
    console.error("❌ Server failed:", error.message);
    process.exit(1);
  }
};

// Start server (Vercel handles this differently)
if (process.env.VERCEL !== "1") {
  startServer();
}

module.exports = app;
