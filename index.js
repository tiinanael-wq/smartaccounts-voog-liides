// index.js – Voog → SmartAccounts liidestuse server Replitis

const express = require("express");
const bodyParser = require("body-parser");
const fetch = require("node-fetch");
const crypto = require("crypto");

const app = express();

// Lihtne CORS, et Voog (adajohanna.ee) saaks päringuid teha
app.use((req, res, next) => {
  // soovi korral võid '*' asemel panna täpse domeeni: 'https://adajohanna.ee'
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

app.use(bodyParser.json());

// SmartAccountsi võtmed tulevad keskkonnamuutujatest (Repliti Secrets)
const SA_API_KEY = process.env.SA_API_KEY;
const SA_API_SECRET = process.env.SA_API_SECRET;

// Eesti aja ajatempel ddMMyyyyHHmmss
function getEstonianTimestamp() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("et-EE", {
    timeZone: "Europe/Tallinn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;

  const day = get("day");
  const month = get("month");
  const year = get("year");
  const hour = get("hour");
  const minute = get("minute");
  const second = get("second");

  return `${day}${month}${year}${hour}${minute}${second}`;
}

// Üldine SmartAccountsi API kõne
async function callSmartAccounts(path, method, bodyObj) {
  if (!SA_API_KEY || !SA_API_SECRET) {
    throw new Error(
      "SA_API_KEY või SA_API_SECRET on puudu – kontrolli Repliti Secrets seadistust.",
    );
  }

  const timestamp = getEstonianTimestamp();
  const apikey = SA_API_KEY;
  const bodyString = bodyObj ? JSON.stringify(bodyObj) : "";

  const baseParams = `timestamp=${timestamp}&apikey=${apikey}`;
  const stringToSign = baseParams + bodyString;

  const signature = crypto
    .createHmac("sha256", SA_API_SECRET)
    .update(stringToSign, "utf8")
    .digest("hex");

  const url = `https://sa.smartaccounts.eu/api${path}?${baseParams}&signature=${signature}`;

  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
    },
    body: bodyObj ? bodyString : undefined,
  });

  const text = await res.text();

  if (!res.ok) {
    console.error("SmartAccounts viga:", res.status, text);
    throw new Error("SmartAccounts API viga: " + res.status);
  }

  try {
    return JSON.parse(text);
  } catch (e) {
    console.error("SmartAccountsi JSON parse error:", text);
    throw new Error("SmartAccountsi vastus ei olnud korrektne JSON");
  }
}

// Leia või loo klient SmartAccountsis
async function findOrCreateClient(customer) {
  const name =
    customer && customer.name && customer.name.trim()
      ? customer.name.trim()
      : "Veebipood";

  const searchBody = {
    nameOrRegCode: name,
  };

  const searchResult = await callSmartAccounts(
    "/purchasesales/clients:get",
    "POST",
    searchBody,
  );

  if (searchResult && Array.isArray(searchResult.clients)) {
    const existing = searchResult.clients.find((c) => c.name === name);
    if (existing && existing.clientId) {
      return existing.clientId;
    }
  }

  const contacts = [];

  if (customer && customer.email) {
    contacts.push({
      type: "EMAIL",
      value: customer.email,
    });
  }

  const addBody = {
    name,
    contacts,
  };

  const addResult = await callSmartAccounts(
    "/purchasesales/clients:add",
    "POST",
    addBody,
  );

  if (!addResult || !addResult.clientId) {
    throw new Error("Kliendi loomine SmartAccountsis ebaõnnestus");
  }

  return addResult.clientId;
}

// Turvaline KM-parsimine (võtab vastu "24", "24.0", "24%", "24,0%" jne)
function parseVat(value) {
  if (value == null) return null;
  if (typeof value === "string") {
    value = value.replace("%", "").trim().replace(",", ".");
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Voogi tellimuse vastuvõtmine – siin eeldame, et body on Voogi order-objekt
app.post("/voog-order", async (req, res) => {
  try {
    const order = req.body;
    console.log("SAABUS PÄRING /voog-order:", JSON.stringify(order, null, 2));

    const orderNumber = order.code || order.number || String(order.id || "");
    const totalAmount = Number(order.total_amount || order.total || 0);
    const currency = order.currency || "EUR";
    const customer = order.customer || {};
    const items = Array.isArray(order.items) ? order.items : [];

    if (!items.length || !totalAmount) {
      throw new Error("Puuduvad reaartiklid või kogusumma");
    }

    const clientId = await findOrCreateClient({
      name: customer.name || order.customer_name,
      email: customer.email || order.customer_email,
    });

    const rows = items.map((item, index) => {
      const price = Number(item.amount || item.price || 0);
      const quantity = Number(item.quantity || 1);
      const sum = Number(item.amount || price * quantity);

      // KM-protsent – loeme Voogi tax_rate/vatPc/vat_pc väljadest, vaikimisi 24
      const vatRaw =
        parseVat(item.tax_rate) ??
        parseVat(item.vatPc) ??
        parseVat(item.vat_pc) ??
        24;

      const vatPc = String(vatRaw); // nt "24"

      const code =
        (item.product && item.product.sku) ||
        item.product_code ||
        item.code ||
        item.sku ||
        "";

      const description =
        item.product_name ||
        (item.product && item.product.name) ||
        item.name ||
        "Toode e-poest";

      return {
        code,
        description,
        price,
        quantity,
        vatPc,
        sum,
        order: index + 1,
      };
    });

    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, "0");
    const dd = String(today.getDate()).padStart(2, "0");
    const dateStr = `${dd}.${mm}.${yyyy}`;

    const invoiceBody = {
      clientId,
      date: dateStr,
      currency,
      totalAmount,
      invoiceNote: `Voog tellimus ${orderNumber}`,
      paymentMethod: "Maksekeskus.ee",
      paymentAmount: totalAmount,
      rows,
    };

    const result = await callSmartAccounts(
      "/purchasesales/clientinvoices:add",
      "POST",
      invoiceBody,
    );

    console.log("Arve loodud SmartAccountsis:", result);

    res.json({
      ok: true,
      invoiceId: result.invoiceId || null,
    });
  } catch (err) {
    console.error("Viga /voog-order töötlemisel:", err);
    res.status(500).json({
      ok: false,
      error: err.message,
    });
  }
});

// Test-endpoint
app.get("/", (req, res) => {
  res.send("Voog → SmartAccounts liidestuse server töötab.");
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server kuulab pordil", PORT);
});
