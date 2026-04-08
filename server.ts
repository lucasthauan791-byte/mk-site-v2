import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import { ebookContent } from "./server/ebookData";
import axios from "axios";
import "dotenv/config";
import admin from "firebase-admin";
import firebaseConfig from "./firebase-applet-config.json" assert { type: "json" };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Firebase Admin
if (!admin.apps.length) {
  admin.initializeApp({
    projectId: firebaseConfig.projectId,
  });
}

const db = admin.firestore();
// If you need to use a specific database ID, you can set the FIRESTORE_DATABASE environment variable
// or use the @google-cloud/firestore package directly.

const ASAAS_API_KEY = process.env.ASAAS_API_KEY;
const ASAAS_API_URL = process.env.ASAAS_API_URL || "https://www.asaas.com/api/v3";

// In-memory store for demo (redundant if using Firestore, but kept for compatibility)
const purchases: Record<string, { productId: string, status: 'pending' | 'paid' }> = {};

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API routes
  app.get("/api/health", (req, res) => {
    res.json({ 
      status: "ok",
      asaasConfigured: !!ASAAS_API_KEY
    });
  });

  // Asaas Checkout Proxy
  app.post("/api/checkout", async (req, res) => {
    const { productId, customerName, customerEmail, customerCpfCnpj, paymentMethod, amount, userId } = req.body;
    
    if (!ASAAS_API_KEY) {
      return res.status(500).json({ success: false, message: "Asaas API Key not configured" });
    }

    try {
      // 1. Check if customer already exists by email or CPF/CNPJ
      let customerId;
      try {
        const searchResponse = await axios.get(`${ASAAS_API_URL}/customers?email=${customerEmail}`, {
          headers: { access_token: ASAAS_API_KEY }
        });
        
        if (searchResponse.data.data && searchResponse.data.data.length > 0) {
          customerId = searchResponse.data.data[0].id;
          console.log(`Found existing customer: ${customerId}`);
          
          // Update customer to ensure they have CPF/CNPJ
          await axios.post(`${ASAAS_API_URL}/customers/${customerId}`, {
            cpfCnpj: customerCpfCnpj
          }, {
            headers: { access_token: ASAAS_API_KEY }
          });
          console.log(`Updated customer ${customerId} with CPF/CNPJ`);
        } else {
          // Create new customer
          const customerResponse = await axios.post(`${ASAAS_API_URL}/customers`, {
            name: customerName,
            email: customerEmail,
            cpfCnpj: customerCpfCnpj,
            externalReference: userId
          }, {
            headers: { access_token: ASAAS_API_KEY }
          });
          customerId = customerResponse.data.id;
          console.log(`Created new customer: ${customerId}`);
        }
      } catch (custError: any) {
        console.error("Customer Search/Create Error:", custError.response?.data || custError.message);
        throw custError;
      }

      // 2. Create Payment
      const purchaseId = `pur_${Math.random().toString(36).substr(2, 9)}`;
      const paymentResponse = await axios.post(`${ASAAS_API_URL}/payments`, {
        customer: customerId,
        billingType: paymentMethod === 'pix' ? 'PIX' : 'CREDIT_CARD',
        value: amount,
        dueDate: new Date(Date.now() + 86400000).toISOString().split('T')[0], // 1 day from now
        description: `Compra do produto ${productId} na MKinnovate`,
        externalReference: purchaseId
      }, {
        headers: { access_token: ASAAS_API_KEY }
      });

      const paymentId = paymentResponse.data.id;
      purchases[purchaseId] = { productId, status: 'pending' };

      let pixData = null;
      if (paymentMethod === 'pix') {
        try {
          const pixResponse = await axios.get(`${ASAAS_API_URL}/payments/${paymentId}/pixQrCode`, {
            headers: { access_token: ASAAS_API_KEY }
          });
          pixData = pixResponse.data;
        } catch (pixError) {
          console.error("Error fetching PIX QR Code:", pixError);
        }
      }

      res.json({ 
        success: true, 
        purchaseId,
        paymentLink: paymentResponse.data.invoiceUrl,
        paymentId: paymentId,
        pixData
      });
    } catch (error: any) {
      console.error("Asaas Error:", error.response?.data || error.message);
      res.status(500).json({ 
        success: false, 
        message: "Erro ao processar pagamento com Asaas",
        details: error.response?.data
      });
    }
  });

  // Download Project ZIP
  app.get("/api/project-zip", (req, res) => {
    const zipPath = path.join(process.cwd(), "mkinnovate_site.zip");
    res.download(zipPath, "mkinnovate_site.zip");
  });

  // Download Route
  app.get("/api/download/:purchaseId", async (req, res) => {
    const { purchaseId } = req.params;
    
    try {
      // Check Firestore for purchase status
      const purchaseDoc = await db.collection('purchases').doc(purchaseId).get();
      
      if (!purchaseDoc.exists) {
        return res.status(404).send("Compra não encontrada.");
      }

      const purchaseData = purchaseDoc.data();
      if (purchaseData?.status !== 'paid') {
        return res.status(403).send("Pagamento ainda não confirmado.");
      }

      const content = ebookContent[purchaseData.productId] || "Conteúdo não disponível.";
      
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Content-Disposition', `attachment; filename=MKinnovate_Ebook_${purchaseData.productId}.txt`);
      res.send(content);
    } catch (error) {
      console.error("Download Error:", error);
      res.status(500).send("Erro ao processar download.");
    }
  });

  // Asaas Webhook
  app.post("/api/webhook/asaas", async (req, res) => {
    const { event, payment } = req.body;
    const webhookToken = req.headers['asaas-access-token'];

    // Security Check: Verify webhook token if configured
    if (process.env.ASAAS_WEBHOOK_TOKEN && webhookToken !== process.env.ASAAS_WEBHOOK_TOKEN) {
      console.warn("Unauthorized Asaas Webhook attempt blocked.");
      return res.status(401).send("Unauthorized");
    }

    console.log(`Asaas Webhook: ${event} for Payment ${payment.id}`);
    
    const purchaseId = payment.externalReference;
    if (!purchaseId) {
      return res.status(200).send("OK - No externalReference");
    }

    try {
      const purchaseRef = db.collection('purchases').doc(purchaseId);
      
      switch (event) {
        case 'PAYMENT_CONFIRMED':
        case 'PAYMENT_RECEIVED':
          await purchaseRef.update({
            status: 'paid',
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            asaasPaymentId: payment.id,
            paymentDate: payment.confirmedDate || payment.paymentDate
          });
          console.log(`✅ Purchase ${purchaseId} marked as PAID`);
          break;

        case 'PAYMENT_OVERDUE':
          await purchaseRef.update({
            status: 'overdue',
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          });
          console.log(`⚠️ Purchase ${purchaseId} marked as OVERDUE`);
          break;

        case 'PAYMENT_DELETED':
        case 'PAYMENT_REFUNDED':
          await purchaseRef.update({
            status: 'cancelled',
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          });
          console.log(`❌ Purchase ${purchaseId} marked as CANCELLED/REFUNDED`);
          break;

        default:
          console.log(`ℹ️ Event ${event} ignored for purchase ${purchaseId}`);
      }
    } catch (error) {
      console.error(`Error processing Asaas Webhook for ${purchaseId}:`, error);
      // Return 200 anyway to prevent Asaas from retrying indefinitely if it's a logic error
      // but log it for investigation
    }
    
    res.status(200).send("OK");
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
