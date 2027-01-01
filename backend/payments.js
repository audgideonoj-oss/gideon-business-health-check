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

// Validate Paystack configuration
function checkPaystackKey(req, res, next) {
    if (!PAYSTACK_SECRET_KEY) {
        return res.status(503).json({
            status: false,
            message: "Payment service is not configured."
        });
    }

    next();
}

// Validate customer input
function validateCustomer(req, res, next) {
    const {
        clientName,
        clientEmail,
        serviceName
    } = req.body || {};

    if (
        typeof clientName !== "string" ||
        typeof clientEmail !== "string" ||
        typeof serviceName !== "string"
    ) {
        return res.status(400).json({
            status: false,
            message: "Valid name, email and service are required."
        });
    }

    req.customer = {
        clientName: clientName.trim(),
        clientEmail: clientEmail.trim().toLowerCase(),
        businessName:
            typeof req.body.businessName === "string"
                ? req.body.businessName.trim()
                : "My Business",
        serviceName: serviceName.trim(),
        healthScore: req.body.healthScore ?? null,
        healthStatus: req.body.healthStatus ?? null,
        priorityArea: req.body.priorityArea ?? null
    };

    if (
        !req.customer.clientName ||
        req.customer.clientName.length > 150 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.customer.clientEmail) ||
        req.customer.clientEmail.length > 255 ||
        req.customer.businessName.length > 200
    ) {
        return res.status(400).json({
            status: false,
            message: "Please provide valid customer details."
        });
    }

    next();
}

// Initialize payment
router.post(
    "/initialize",
    checkPaystackKey,
    validateCustomer,
    async (req, res) => {
        const customer = req.customer;
        const amountKobo = SERVICES[customer.serviceName];

        if (!amountKobo) {
            return res.status(400).json({
                status: false,
                message: "Invalid service selected."
            });
        }

        const reference = "GBHC-" + crypto.randomUUID();

        try {
            // Save pending payment before contacting Paystack
            await pool.query(
                `INSERT INTO payments
                (reference, client_name, client_email, business_name,
                 service_name, amount_kobo, health_score, health_status,
                 priority_area)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                [
                    reference,
                    customer.clientName,
                    customer.clientEmail,
                    customer.businessName || "My Business",
                    customer.serviceName,
                    amountKobo,
                    customer.healthScore,
                    customer.healthStatus,
                    customer.priorityArea
                ]
            );

            const response = await axios.post(
                "https://api.paystack.co/transaction/initialize",
                {
                    email: customer.clientEmail,
                    amount: amountKobo,
                    currency: "NGN",
                    reference,
                    metadata: {
                        client_name: customer.clientName,
                        business_name: customer.businessName || "My Business",
                        service: customer.serviceName
                    },
                    callback_url: process.env.PAYSTACK_CALLBACK_URL
                },
                {
                    headers: {
                        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
                        "Content-Type": "application/json"
                    },
                    timeout: 30000
                }
            );

            if (
                !response.data.status ||
                !response.data.data?.authorization_url
            ) {
                throw new Error("Paystack initialization failed.");
            }

            return res.json({
                status: true,
                authorization_url:
                    response.data.data.authorization_url,
                reference
            });

        } catch (error) {
            console.error(
                "Payment initialization error:",
                error.response?.data || error.message
            );

            // Mark the pending record as failed when possible.
            // Do not delete it: Paystack may have initialized
            // the transaction before a network interruption.
            try {
                await pool.query(
                    `UPDATE payments
                     SET payment_status = 'failed'
                     WHERE reference = $1
                     AND payment_status = 'pending'`,
                    [reference]
                );
            } catch (databaseError) {
                console.error(
                    "Could not update payment record:",
                    databaseError.message
                );
            }

            return res.status(502).json({
                status: false,
                message: "Unable to initialize payment. Please try again."
            });
        }
    }
);

// Verify payment
router.get(
    "/verify/:reference",
    checkPaystackKey,
    async (req, res) => {
        try {
            const reference = req.params.reference;

            if (
                !/^GBHC-[a-f0-9-]{36}$/i.test(reference)
            ) {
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

            // Verify directly with Paystack
            const response = await axios.get(
                `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
                {
                    headers: {
                        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`
                    },
                    timeout: 30000
                }
            );

            const transaction = response.data.data;

            const customerEmail =
                transaction.customer?.email?.toLowerCase();

            if (
    !response.data.status ||
    transaction.reference !== reference ||
    Number(transaction.amount) !== Number(payment.amount_kobo) ||
    transaction.currency !== "NGN" ||
    !customerEmail ||
    customerEmail !== payment.client_email.toLowerCase()
) {
    return res.status(400).json({
        status: false,
        message: "Payment details could not be verified."
    });
}

// Handle unsuccessful Paystack transactions.
if (transaction.status !== "success") {

    if (transaction.status === "failed") {
        await pool.query(
            `UPDATE payments
             SET payment_status = 'failed'
             WHERE reference = $1
             AND payment_status = 'pending'`,
            [reference]
        );
    }

    return res.status(400).json({
        status: false,
        paymentStatus: transaction.status,
        message: transaction.status === "failed"
            ? "Payment was declined or unsuccessful."
            : "Payment has not been completed successfully."
    });
}
            // Update only if this transaction has not already
            // been verified with a different transaction ID.
            const updateResult = await pool.query(
                `UPDATE payments
                 SET payment_status = 'success',
                     paystack_transaction_id = $1,
                     verified_at = COALESCE(verified_at, NOW())
                 WHERE reference = $2
                 AND (
                     paystack_transaction_id IS NULL
                     OR paystack_transaction_id = $1
                 )
                 RETURNING reference`,
                [transaction.id, reference]
            );

            if (updateResult.rowCount !== 1) {
                return res.status(409).json({
                    status: false,
                    message: "Payment record could not be updated safely."
                });
            }

         return res.json({
    status: true,
    message: "Payment successfully verified.",
    reference,
    clientName: payment.client_name,
    clientEmail: payment.client_email,
    businessName: payment.business_name,
    service: payment.service_name,
    amount: Number(payment.amount_kobo),
    currency: "NGN",
    healthScore: payment.health_score,
    healthStatus: payment.health_status,
    priorityArea: payment.priority_area
});
        } catch (error) {
            console.error(
                "Payment verification error:",
                error.response?.data || error.message
            );

            return res.status(502).json({
                status: false,
                message: "Unable to verify payment at this time."
            });
        }
    }
);

// Paystack webhook
router.post(
    "/webhook",
    checkPaystackKey,
    async (req, res) => {
try {
            const signature = req.headers["x-paystack-signature"];

            if (!signature || !Buffer.isBuffer(req.body)) {
                return res.sendStatus(400);
            }

            const expectedSignature = crypto
                .createHmac("sha512", PAYSTACK_SECRET_KEY)
                .update(req.body)
                .digest("hex");

            const received = Buffer.from(signature, "utf8");
            const expected = Buffer.from(expectedSignature, "utf8");

            if (
                received.length !== expected.length ||
                !crypto.timingSafeEqual(received, expected)
            ) {
                return res.sendStatus(401);
            }

            const event = JSON.parse(req.body.toString("utf8"));

            if (event.event !== "charge.success") {
                return res.sendStatus(200);
            }

            const transaction = event.data;
            const reference = transaction.reference;

            if (!reference || !/^GBHC-[a-f0-9-]{36}$/i.test(reference)) {
                return res.sendStatus(200);
            }

            const paymentResult = await pool.query(
                "SELECT * FROM payments WHERE reference = $1",
                [reference]
            );

            if (paymentResult.rows.length === 0) {
                return res.sendStatus(200);
            }

            const payment = paymentResult.rows[0];

            if (
                transaction.status !== "success" ||
                Number(transaction.amount) !== Number(payment.amount_kobo) ||
                transaction.currency !== "NGN" ||
                transaction.customer?.email?.toLowerCase() !==
                    payment.client_email.toLowerCase()
            ) {
                return res.sendStatus(200);
            }

            await pool.query(
                `UPDATE payments
                 SET payment_status = 'success',
                     paystack_transaction_id = $1,
                     verified_at = COALESCE(verified_at, NOW())
                 WHERE reference = $2
                 AND (
                     paystack_transaction_id IS NULL
                     OR paystack_transaction_id = $1
                 )`,
                [transaction.id, reference]
            );

            return res.sendStatus(200);

        } catch (error) {
            console.error(
                "Paystack webhook error:",
                error.message
            );

            return res.sendStatus(500);
        }
    }
);

module.exports = router;