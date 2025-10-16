// server.js
const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const MidtransClient = require("midtrans-client");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(bodyParser.json());

// --- Load config from env ---
const MIDTRANS_SERVER_KEY = process.env.MIDTRANS_SERVER_KEY || "MIDTRANS_SERVER_KEY_PLACEHOLDER";
const MIDTRANS_CLIENT_KEY = process.env.MIDTRANS_CLIENT_KEY || "MIDTRANS_CLIENT_KEY_PLACEHOLDER";
// FIREBASE_SERVICE_ACCOUNT is the full JSON string of service account
const FIREBASE_SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT || null;

if (!FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_SERVICE_ACCOUNT env not found. Exiting.");
  process.exit(1);
}

// initialize firebase admin
let serviceAccount;
try {
  serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT);
} catch (e) {
  console.error("Failed to parse FIREBASE_SERVICE_ACCOUNT:", e.message);
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});
const db = admin.firestore();

// initialize midtrans snap
const snap = new MidtransClient.Snap({
  isProduction: false,
  serverKey: MIDTRANS_SERVER_KEY,
  clientKey: MIDTRANS_CLIENT_KEY,
});

// health check
app.get("/", (req, res) => res.json({ ok: true, ts: Date.now() }));

// create transaction endpoint (called by frontend)
app.post("/create-transaction", async (req, res) => {
  try {
    const { orderId, total, items, customer } = req.body;

    if (!orderId || !total || !items) {
      return res.status(400).json({ error: "orderId, total, items required" });
    }

    const parameter = {
      transaction_details: {
        order_id: orderId,
        gross_amount: total,
      },
      item_details: items.map((i) => ({
        id: i.id || i.productId || "item",
        price: i.price,
        quantity: i.qty || i.quantity || 1,
        name: i.name || i.productName || "Item",
      })),
      enabled_payments: ["gopay", "shopeepay", "qris", "dana"],
      customer_details: customer || { first_name: "Customer" },
    };

    const charge = await snap.createTransaction(parameter);
    // save minimal order record in Firestore
    await db.collection("orders").doc(orderId).set({
      items,
      total,
      status: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // return snap token + redirect url for frontend
    return res.json({
      snapToken: charge.token,
      redirect_url: charge.redirect_url,
      raw: charge,
      clientKey: MIDTRANS_CLIENT_KEY,
    });
  } catch (err) {
    console.error("create-transaction error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// midtrans notify (webhook) endpoint
app.post("/midtrans-notify", async (req, res) => {
  try {
    const notification = req.body;
    // notification structure may vary depending on API used
    const orderId =
      notification.order_id ||
      (notification.transaction_details && notification.transaction_details.order_id);

    const status = notification.transaction_status || notification.status;

    if (!orderId) {
      console.warn("notify: no order id");
      return res.status(400).send("no order id");
    }

    // update order doc
    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      console.warn("notify: order not found", orderId);
      // still respond 200 to Midtrans to avoid retries, or 404 if you prefer
      return res.status(200).send("order not found");
    }

    await orderRef.update({
      status,
      midtrans: notification,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // if payment success -> reduce stock and add stock log
    if (["capture", "settlement", "success", "paid"].includes(status)) {
      const orderData = orderSnap.data();
      if (orderData && orderData.items) {
        const batch = db.batch();
        for (const it of orderData.items) {
          const pRef = db.collection("products").doc(it.id);
          batch.update(pRef, { stock: admin.firestore.FieldValue.increment(- (it.qty || it.quantity || 1)) });
          // add stock log (async)
          db.collection("stockLogs").add({
            productId: it.id,
            delta: - (it.qty || it.quantity || 1),
            reason: "sale",
            orderId,
            at: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
        await batch.commit();
      }
    }

    return res.status(200).send("ok");
  } catch (err) {
    console.error("notify error:", err);
    return res.status(500).send(err.message);
  }
});

// start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server listening on port", PORT);
});
