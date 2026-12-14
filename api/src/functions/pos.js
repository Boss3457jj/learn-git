const { app } = require("@azure/functions");
const sql = require("mssql");

const config = {
  server: process.env.DB_SERVER,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  options: { encrypt: true },
  connectionTimeout: 60000,
  requestTimeout: 60000,
};
.input("cashier", sql.NVarChar(100), String(body.cashier || "").slice(0, 100) || null)
.query("INSERT INTO Sales (Total, PaymentMethod, Cashier) OUTPUT INSERTED.SaleID VALUES (@total, @payment, @cashier)");
let poolPromise;
function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(config).connect().catch((err) => {
      poolPromise = null;
      throw err;
    });
  }
  return poolPromise;
}
// ประวัติบิล (ล่าสุดก่อน)
app.http("billsList", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "bills",
  handler: async (request, context) => {
    try {
      const pool = await getPool();
      const limit = Math.min(parseInt(request.query.get("limit")) || 50, 200);
      const result = await pool.request()
        .input("limit", sql.Int, limit)
        .query("SELECT TOP (@limit) * FROM Sales ORDER BY SaleID DESC");
      return { jsonBody: result.recordset };
    } catch (err) {
      context.error("bills list error:", err);
      return { status: 500, jsonBody: { error: "โหลดประวัติบิลไม่สำเร็จ" } };
    }
  },
});

// รายการสินค้าในบิลเดียว
app.http("billItems", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "bills/{id}",
  handler: async (request, context) => {
    const id = parseInt(request.params.id);
    if (!Number.isInteger(id)) {
      return { status: 400, jsonBody: { error: "เลขบิลไม่ถูกต้อง" } };
    }
    try {
      const pool = await getPool();
      const result = await pool.request()
        .input("id", sql.Int, id)
        .query(`
          SELECT p.Name, si.Quantity, si.UnitPrice
          FROM SaleItems si
          JOIN Products p ON p.ProductID = si.ProductID
          WHERE si.SaleID = @id
        `);
      return { jsonBody: result.recordset };
    } catch (err) {
      context.error("bill items error:", err);
      return { status: 500, jsonBody: { error: "โหลดรายการในบิลไม่สำเร็จ" } };
    }
  },
});
// ดึงรายการสินค้า
app.http("products", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "products",
  handler: async (request, context) => {
    try {
      const pool = await getPool();
      const result = await pool.request().query(
        "SELECT ProductID, Barcode, Name, Price, Stock FROM Products ORDER BY ProductID"
      );
      return { jsonBody: result.recordset };
    } catch (err) {
      context.error("products API error:", err);
      return { status: 500, jsonBody: { error: "ดึงสินค้าไม่ได้ ลองใหม่อีกครั้ง" } };
    }
  },
});

// บันทึกการขายและตัดสต็อก
app.http("sales", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "sales",
  handler: async (request, context) => {
    const body = await request.json().catch(() => null);
    const items = body && body.items;
    const isValid = (n) => Number.isInteger(n) && n > 0;
    if (
      !Array.isArray(items) || items.length === 0 || items.length > 100 ||
      !items.every((i) => i && isValid(i.productId) && isValid(i.quantity) && i.quantity <= 1000)
    ) {
      return { status: 400, jsonBody: { error: "รายการสินค้าไม่ถูกต้อง" } };
    }
    const payment = String(body.paymentMethod || "เงินสด").slice(0, 30);

    // รวมสินค้าที่ซ้ำกัน
    const cart = new Map();
    for (const i of items) {
      cart.set(i.productId, (cart.get(i.productId) || 0) + i.quantity);
    }

    let tx;
    try {
      const pool = await getPool();
      tx = new sql.Transaction(pool);
      await tx.begin();

      let totalSatang = 0;
      const lines = [];
      for (const [productId, quantity] of [...cart].sort((a, b) => a[0] - b[0])) {
        // ใช้ราคาจากฐานข้อมูล ไม่เชื่อราคาจากหน้าเว็บ
        const r = await new sql.Request(tx)
          .input("id", sql.Int, productId)
          .input("qty", sql.Int, quantity)
          .query(
            "UPDATE Products SET Stock = Stock - @qty OUTPUT INSERTED.Price WHERE ProductID = @id AND Stock >= @qty"
          );
        if (r.recordset.length === 0) {
          await tx.rollback();
          return { status: 409, jsonBody: { error: `สินค้ารหัส ${productId} ไม่พบหรือสต็อกไม่พอ` } };
        }
        const price = r.recordset[0].Price;
        totalSatang += Math.round(price * 100) * quantity;
        lines.push({ productId, quantity, price });
      }

      const total = totalSatang / 100;
      const sale = await new sql.Request(tx)
        .input("total", sql.Decimal(10, 2), total)
        .input("payment", sql.NVarChar(30), payment)
        .query(
          "INSERT INTO Sales (Total, PaymentMethod) OUTPUT INSERTED.SaleID VALUES (@total, @payment)"
        );
      const saleId = sale.recordset[0].SaleID;

      for (const line of lines) {
        await new sql.Request(tx)
          .input("saleId", sql.Int, saleId)
          .input("productId", sql.Int, line.productId)
          .input("qty", sql.Int, line.quantity)
          .input("price", sql.Decimal(10, 2), line.price)
          .query(
            "INSERT INTO SaleItems (SaleID, ProductID, Quantity, UnitPrice) VALUES (@saleId, @productId, @qty, @price)"
          );
      }
.input("cashier", sql.NVarChar(100), String(body.cashier || "").slice(0, 100) || null)
.query("INSERT INTO Sales (Total, PaymentMethod, Cashier) OUTPUT INSERTED.SaleID VALUES (@total, @payment, @cashier)");
      await tx.commit();
      return { status: 201, jsonBody: { saleId, total } };
    } catch (err) {
      if (tx) await tx.rollback().catch(() => {});
      context.error("sales API error:", err);
      return { status: 500, jsonBody: { error: "บันทึกการขายไม่สำเร็จ" } };
    }
  },
});
