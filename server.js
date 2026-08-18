const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');

const app = express();
app.use(cors());
app.use(express.json());

// Firebase Admin SDK Initialize කිරීම
// Render.com Environment Variable එකෙන් හෝ local file එකෙන් service account එක ගනී
const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT 
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT) 
  : require('./serviceAccountKey.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const COMMISSIONS = [2.00, 1.00, 0.75, 0.75, 0.50]; // Level 1-5 ($5 Pool)

// 1. Process Purchase & Distribute Level 1-5 Commissions
app.post('/api/process-purchase', async (req, res) => {
  try {
    const { idToken } = req.body;
    if (!idToken) return res.status(401).json({ error: "Unauthorized" });

    // User verify කිරීම
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    const buyerUid = decodedToken.uid;

    const buyerDoc = await db.collection("users").doc(buyerUid).get();
    if (!buyerDoc.exists) return res.status(404).json({ error: "User not found" });

    let currentRefCode = buyerDoc.data().referredBy;
    let batch = db.batch();
    let distributionLogs = [];

    // Loop Level 1 to 5
    for (let level = 0; level < 5; level++) {
      if (!currentRefCode) break;

      const uplineQuery = await db.collection("users")
        .where("referralCode", "==", currentRefCode)
        .limit(1)
        .get();

      if (!uplineQuery.empty) {
        const uplineDoc = uplineQuery.docs[0];
        const commissionAmount = COMMISSIONS[level];

        batch.update(uplineDoc.ref, {
          walletBalance: admin.firestore.FieldValue.increment(commissionAmount)
        });

        distributionLogs.push({ level: level + 1, uplineUid: uplineDoc.id, amount: commissionAmount });
        currentRefCode = uplineDoc.data().referredBy;
      } else {
        break;
      }
    }

    // Transaction Record එකක් තැබීම
    const txRef = db.collection("transactions").doc();
    batch.set(txRef, {
      buyerUid: buyerUid,
      amountPaid: 10.00,
      commissionsPaid: distributionLogs,
      timestamp: new Date().toISOString()
    });

    await batch.commit();

    return res.json({ 
      success: true, 
      message: `$10 Purchase successful! $${distributionLogs.reduce((a,b)=>a+b.amount,0).toFixed(2)} distributed.` 
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
});

// 2. Request Withdrawal (User)
app.post('/api/request-withdrawal', async (req, res) => {
  try {
    const { idToken, amount, paymentDetails } = req.body;
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    const uid = decodedToken.uid;

    const userRef = db.collection("users").doc(uid);
    const userDoc = await userRef.get();
    if (!userDoc.exists) return res.status(404).json({ error: "User not found" });

    const userData = userDoc.data();
    if (userData.walletBalance < amount) {
      return res.status(400).json({ error: "Insufficient wallet balance." });
    }

    const batch = db.batch();
    batch.update(userRef, { walletBalance: admin.firestore.FieldValue.increment(-amount) });

    const withdrawRef = db.collection("withdrawals").doc();
    batch.set(withdrawRef, {
      userId: uid,
      userName: userData.name,
      userEmail: userData.email,
      amount: parseFloat(amount),
      paymentDetails: paymentDetails,
      status: "pending",
      createdAt: new Date().toISOString()
    });

    await batch.commit();
    return res.json({ success: true, message: "Withdrawal request submitted!" });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// 3. Process Withdrawal (Admin Approve / Reject)
app.post('/api/process-withdrawal-admin', async (req, res) => {
  try {
    const { idToken, requestId, action } = req.body;
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    
    // Admin check
    const adminDoc = await db.collection("users").doc(decodedToken.uid).get();
    if (!adminDoc.exists || adminDoc.data().role !== "admin") {
      return res.status(403).json({ error: "Access Denied. Admin only." });
    }

    const withdrawRef = db.collection("withdrawals").doc(requestId);
    const withdrawDoc = await withdrawRef.get();
    if (!withdrawDoc.exists) return res.status(404).json({ error: "Request not found" });

    const wData = withdrawDoc.data();
    if (wData.status !== "pending") return res.status(400).json({ error: "Already processed" });

    const batch = db.batch();

    if (action === "approve") {
      batch.update(withdrawRef, { status: "approved", processedAt: new Date().toISOString() });
    } else if (action === "reject") {
      const userRef = db.collection("users").doc(wData.userId);
      batch.update(userRef, { walletBalance: admin.firestore.FieldValue.increment(wData.amount) });
      batch.update(withdrawRef, { status: "rejected", processedAt: new Date().toISOString() });
    }

    await batch.commit();
    return res.json({ success: true, message: `Withdrawal ${action}d successfully.` });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));