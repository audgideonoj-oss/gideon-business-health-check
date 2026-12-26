require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");

const app = express();
const paymentRoutes = require("./payments");
const PORT = process.env.PORT || 4000;

app.use(helmet());

app.use(cors({
    origin: "https://audgideonoj-oss.github.io"
}));

// Preserve the original Paystack webhook body for signature verification
app.use("/api/payments/webhook", express.raw({
    type: "application/json",
    limit: "100kb"
}));

// Parse normal JSON requests
app.use(express.json({ limit: "10kb" }));

const paymentLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
        status: false,
        message: "Too many payment requests. Please try again later."
    }
});

app.get("/", (req, res) => {
    res.json({
        status: true,
        message: "Gideon Business Health Check payment server is running."
    });
});

app.use("/api/payments", paymentLimiter);
app.use("/api/payments", paymentRoutes);

app.listen(PORT, () => {
    console.log(`Business Health Check backend running on port ${PORT}`);
});
