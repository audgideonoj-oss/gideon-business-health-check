const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const pool = require("./db");

const router = express.Router();

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;

const SERVICES = {
    "Quick Financial Review": 500000,
    "Detailed Business Review": 1500000,
    "Comprehensive Financial Review": 2500000
};

// Check that Paystack is configured
function checkPaystackKey(req, res, next) {
    if (!PAYSTACK_SECRET_KEY) {
        return res.status(503).json({
            status: false,
            message: "Payment service is not configured yet."
        });
    }
    next();
}

// Payment initialization route
router.post("/initialize", checkPaystackKey, async (req, res) => {
    try {
        const {
            clientName,
            clientEmail,
            businessName,
            serviceName,
            healthScore,
            healthStatus,
            priorityArea
        } = req.body;

        if (!clientName || !clientEmail || !serviceName) {
            return res.status(400).json({
                status: false,
                message: "Name, email and service are required."
            });
        }

        const amountKobo = SERVICES[serviceName];

        if (!amountKobo) {
            return res.status(400).json({
                status: false,
                message: "Invalid service selected."
            });
        }

        const reference = "GBHC-" + crypto.randomUUID();

        const paystackResponse = await axios.post(
            "https://api.paystack.co/transaction/initialize",
            {
                email: clientEmail,
                amount: amountKobo,
                currency: "NGN",
                reference: reference,
                metadata: {
                    client_name: clientName,
                    business_name: businessName || "My Business",
                    service: serviceName
                },
                callback_url: process.env.PAYSTACK_CALLBACK_URL
            },
            {
                headers: {
                    Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
                    "Content-Type": "application/json"
                }
            }
        );

        if (!paystackResponse.data.status) {
            throw new Error("Paystack initialization failed.");
        }

        await pool.query(
            `INSERT INTO payments
            (reference, client_name, client_email, business_name,
             service_name, amount_kobo, health_score, health_status,
             priority_area)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
                reference,
                clientName,
                clientEmail,
                businessName || "My Business",
                serviceName,
                amountKobo,
                healthScore || null,
                healthStatus || null,
                priorityArea || null
            ]
        );

        res.json({
            status: true,
            authorization_url: paystackResponse.data.data.authorization_url,
            reference: reference
        });

    } catch (error) {
        console.error(
            "Payment initialization error:",
            error.response?.data || error.message
        );

        res.status(500).json({
            status: false,
            message: "Unable to initialize payment. Please try again."
        });
    }
});

// Verify a Paystack transaction
router.get("/verify/:reference", checkPaystackKey, async (req, res) => {
    try {
        const { reference } = req.params;

        if (!reference || !/^GBHC-[a-f0-9-]+$/i.test(reference)) {
            return res.status(400).json({
                status: false,
                message: "Invalid payment reference."
            });
        }

        const paymentResult = await pool.query(
            "SELECT * FROM payments WHERE reference = $1",
            [reference]
        );

        if (paymentResult.rows.length === 0) {
            return res.status(404).json({
                status: false,
                message: "Payment record not found."
            });
        }

        const payment = paymentResult.rows[0];

        const response = await axios.get(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
            {
                headers: {
                    Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`
                }
            }
        );

        const transaction = response.data.data;

        if (
            !response.data.status ||
            transaction.status !== "success" ||
            transaction.reference !== reference ||
            transaction.amount !== Number(payment.amount_kobo) ||
            transaction.currency !== "NGN" ||
            transaction.customer.email.toLowerCase() !== payment.client_email.toLowerCase()
        ) {
            return res.status(400).json({
                status: false,
                message: "Payment could not be verified."
            });
        }

        await pool.query(
            `UPDATE payments
             SET payment_status = 'success',
                 paystack_transaction_id = $1,
                 verified_at = NOW()
             WHERE reference = $2`,
            [transaction.id, reference]
        );

        res.json({
            status: true,
            message: "Payment successfully verified.",
            reference: reference,
            service: payment.service_name,
            amount: Number(payment.amount_kobo),
            currency: "NGN"
        });

    } catch (error) {
        console.error(
            "Payment verification error:",
            error.response?.data || error.message
        );

        res.status(500).json({
            status: false,
            message: "Unable to verify payment at this time."
        });
    }
});

module.exports = router;