const express = require("express");
const cors = require("cors");
require("dotenv").config();
const app = express();
const port = process.env.PORT || 3000;
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const stripe = require("stripe")(process.env.STRIPE_SECRET);
const crypto = require("crypto");
const admin = require("firebase-admin");

// no need of this line, below we decode the serviceAccount from env file
// const serviceAccount = require("./zap-shift-firebase-adminsdk.json");

const decoded = Buffer.from(process.env.FB_SERVICE_KEY, "base64").toString(
  "utf8"
);
const serviceAccount = JSON.parse(decoded);

const { count } = require("console");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const generateTrackingId = () => {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const random = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `ZAP-${date}-${random}`;
};

// middleware
app.use(express.json());
app.use(cors());

const verifyFBToken = async (req, res, next) => {
  const authorizationToken = req.headers.authorization;
  if (!authorizationToken) {
    return res.status(401).send({ message: "unauthorized access" });
  }
  const token = authorizationToken.split(" ")[1];
  if (!token) {
    return res.status(401).send({ message: "unauthorized access" });
  }
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    console.log("decoded token", decoded);
    req.decoded_email = decoded.email;
    next();
  } catch (error) {
    return res.status(401).send({ message: "unauthorized access" });
  }

 
};

const uri = `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.k11w7kv.mongodb.net/?appName=Cluster0`;
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

app.get("/", (req, res) => {
  res.send("Zap is Shifting!");
});

const run = async () => {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    await client.connect();

    const database = client.db("zap_shift_db");
    const usersCollection = database.collection("users");
    const parcelsCollection = database.collection("parcels");
    const paymentCollection = database.collection("payments");
    const ridersCollection = database.collection("riders");
    const trackingsCollection = database.collection("trackings");

    // middleware with database access
    // verify admin before admin activity
    // must use verifyFBToken before use verifyAdmin
    const verifyAdmin = async (req, res, next) => {
      const email = req.decoded_email;
      const query = { email };
      const user = await usersCollection.findOne(query);
      if (!user || user.role !== "admin") {
        return res.status(403).send({ message: "forbidden access" });
      }
      next();
    };

    const verifyRider = async (req, res, next) => {
      const email = req.decoded_email;
      const query = { email };
      const user = await usersCollection.findOne(query);
      if (!user || user.role !== "rider") {
        return res.status(403).send({ message: "forbidden access" });
      }
      next();
    };

    const logTracking = async (tracking_id, status) => {
      const log = {
        tracking_id,
        status,
        details: status.split("-").join(" "),
        created_at: new Date().toISOString(),
      };

      const result = await trackingsCollection.insertOne(log);
      return result;
    };

    // users related apis
    app.get("/users", verifyFBToken, async (req, res) => {
      const searchText = req.query.searchText;
      const query = {};
      if (searchText) {
        // search by single value
        // query.name = {$regex: searchText, $options: "i"}

        // search by multiple value
        query.$or = [
          { name: { $regex: searchText, $options: "i" } },
          { email: { $regex: searchText, $options: "i" } },
        ];
      }
      const result = await usersCollection.find(query).toArray();
      res.send(result);
    });

    app.get("/users/:email/role", async (req, res) => {
      const email = req.params.email;
      const query = { email };
      const user = await usersCollection.findOne(query);
      res.send({ role: user?.role || "user" });
    });

    app.post("/users", async (req, res) => {
      const user = req.body;
      user.role = "user";
      user.created_at = new Date().toISOString();
      const email = user.email;
      const userExist = await usersCollection.findOne({ email });
      if (userExist) {
        return res.send({ message: "user already exist" });
      }
      const result = await usersCollection.insertOne(user);
      res.send(result);
    });

    app.patch(
      "/users/:id/role",
      verifyFBToken,
      verifyAdmin,
      async (req, res) => {
        const roleInfo = req.body;
        const id = req.params.id;
        const query = { _id: new ObjectId(id) };
        const updatedDoc = {
          $set: {
            role: roleInfo.role,
          },
        };
        const result = await usersCollection.updateOne(query, updatedDoc);
        res.send(result);
      }
    );

    // parcels api
    app.get("/parcels", async (req, res) => {
      const query = {};
      const { email, delivery_status } = req.query;
      if (email) {
        query.sender_email = email;
      }
      if (delivery_status) {
        query.delivery_status = delivery_status;
      }
      const sortOption = { created_at: -1 };
      const result = await parcelsCollection
        .find(query)
        .sort(sortOption)
        .toArray();
      res.send(result);
    });

    app.get("/parcels/rider", async (req, res) => {
      const { rider_email, delivery_status } = req.query;
      const query = {};
      if (rider_email) {
        query.rider_email = rider_email;
      }
      if (delivery_status !== "parcel-delivered") {
        query.delivery_status = {
          //$in will git the data for the keys we provide
          // $in:["rider-assigned", "rider-arriving"]
          // $nin give us the data for except the provide keys
          $nin: ["parcel-delivered"],
        };
      } else {
        query.delivery_status = delivery_status;
      }
      const result = await parcelsCollection
        .find(query)
        .sort({ created_at: -1 })
        .toArray();
      res.send(result);
    });

    app.get("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelsCollection.findOne(query);
      res.send(result);
    });

    app.get("/parcels/delivery-status/stats", async (req, res) => {
      const pipeline = [
        {
          $group: {
            _id: "$delivery_status",
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            status: "$_id",
            count: 1,
          },
        },
      ];
      const result = await parcelsCollection.aggregate(pipeline).toArray();
      res.send(result);
    });

    app.patch("/parcels/:id", async (req, res) => {
      const {
        rider_id,
        rider_name,
        rider_email,
        rider_phone_no,
        delivery_status,
        work_status,
        tracking_id,
      } = req.body;
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const updatedDoc = {
        $set: {
          delivery_status: delivery_status,
          rider_id: rider_id,
          rider_name: rider_name,
          rider_email: rider_email,
          rider_phone_no: rider_phone_no,
        },
      };
      // update parcel
      const result = await parcelsCollection.updateOne(query, updatedDoc);
      // update rider
      const riderQuery = { _id: new ObjectId(rider_id) };
      const riderUpdatedDoc = {
        $set: {
          work_status: work_status,
        },
      };
      const riderResult = await ridersCollection.updateOne(
        riderQuery,
        riderUpdatedDoc
      );
      logTracking(tracking_id, delivery_status);
      res.send(riderResult);
    });

    // delivery status update
    app.patch("/parcels/:id/status", async (req, res) => {
      const { delivery_status, rider_id, tracking_id } = req.body;
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const updatedDoc = {
        $set: {
          delivery_status,
        },
      };
      if (delivery_status === "parcel-delivered" || "pending-pickup") {
        // update rider
        const riderQuery = { _id: new ObjectId(rider_id) };
        const riderUpdatedDoc = {
          $set: {
            work_status: "available",
          },
        };
        const riderResult = await ridersCollection.updateOne(
          riderQuery,
          riderUpdatedDoc
        );
      }
      const result = await parcelsCollection.updateOne(query, updatedDoc);
      logTracking(tracking_id, delivery_status);
      res.send(result);
    });

    app.post("/parcels", async (req, res) => {
      const parcel = req.body;
      const tracking_id = generateTrackingId();
      parcel.tracking_id = tracking_id;
      logTracking(tracking_id, "parcel-created");
      const result = await parcelsCollection.insertOne(parcel);
      res.send(result);
    });

    app.delete("/parcels/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelsCollection.deleteOne(query);
      res.send(result);
    });

    // payment related apis
    app.post("/payment-checkout-session", async (req, res) => {
      const parcel_info = req.body;
      const amount = parseInt(parcel_info.cost) * 100;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            // Provide the exact Price ID (for example, price_1234) of the product you want to sell
            price_data: {
              currency: "USD",
              unit_amount: amount,
              product_data: {
                name: `Pay for: ${parcel_info.parcel_name}`,
              },
            },

            quantity: 1,
          },
        ],
        customer_email: parcel_info.sender_email,
        metadata: {
          parcel_id: parcel_info.parcel_id,
          parcel_name: parcel_info.parcel_name,
          tracking_id: parcel_info.tracking_id,
        },
        mode: "payment",
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
      });
      res.send({ url: session.url });
    });

    // old
    app.post("/create-checkout-session", async (req, res) => {
      const payment_info = req.body;
      const amount = parseInt(payment_info.cost) * 100;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            // Provide the exact Price ID (for example, price_1234) of the product you want to sell
            price_data: {
              currency: "USD",
              unit_amount: amount,
              product_data: {
                name: payment_info.parcel_name,
              },
            },
            quantity: 1,
          },
        ],
        customer_email: payment_info.sender_email,
        metadata: {
          parcel_id: payment_info.parcel_id,
        },
        mode: "payment",
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
      });
      res.send({ url: session.url });
    });

    // verify-payment

    app.patch("/verify-payment", async (req, res) => {
      const session_id = req.query.session_id;
      const session = await stripe.checkout.sessions.retrieve(session_id);
      console.log(session);
      const transaction_id = session.payment_intent;
      const query = { transaction_id: transaction_id };

      const paymentExist = await paymentCollection.findOne(query);
      console.log("print payment exist", paymentExist);
      if (paymentExist) {
        return res.send({
          message: "Already exist",
          transaction_id,
          tracking_id: paymentExist.tracking_id,
        });
      }

      // user previous one on parcel create which is set to the session during session creation
      const tracking_id = session.metadata.tracking_id;

      if (session.payment_status === "paid") {
        const id = session.metadata.parcel_id;
        const query = { _id: new ObjectId(id) };
        const update = {
          $set: {
            payment_status: "paid",
            delivery_status: "parcel-paid",
          },
        };
        const result = await parcelsCollection.updateOne(query, update);
        const payment = {
          amount: session.amount_total / 100,
          currency: session.currency,
          customer_email: session.customer_email,
          parcel_id: session.metadata.parcel_id,
          parcel_name: session.metadata.parcel_name,
          transaction_id: session.payment_intent,
          payment_status: session.payment_status,
          tracking_id,
          paid_at: new Date().toISOString(),
        };

        const payment_result = await paymentCollection.insertOne(payment);
        logTracking(tracking_id, "parcel-paid");
        return res.send({
          success: true,
          tracking_id,
          transaction_id: session.payment_intent,
          modify_parcel: result,
          payment_info: payment_result,
        });
      }
      return res.send({ success: false });
    });

    // get payments

    app.get("/payments", verifyFBToken, async (req, res) => {
      const email = req.query.email;
      const query = {};
      if (email) {
        query.customer_email = email;

        // check email address
        if (email !== req.decoded_email) {
          return res.status(403).send({ message: "forbidden access" });
        }
      }
      const result = await paymentCollection
        .find(query)
        .sort({ paid_at: -1 })
        .toArray();
      res.send(result);
    });

    //tracking related apis
    app.get("/parcel-track/:tracking_id/logs", async (req, res) => {
      const tracking_id = req.params.tracking_id;
      const query = { tracking_id };
      const result = await trackingsCollection.find(query).toArray();
      res.send(result);
    });

    // rider related apis
    app.get("/riders", async (req, res) => {
      const { status, district, work_status, email } = req.query;
      const query = {};
      if (status) {
        query.status = status;
      }
      if (district) {
        query.district = district;
      }
      if (work_status) {
        query.work_status = work_status;
      }
      if (email) {
        query.email = email;
      }
      const result = await ridersCollection.find(query).toArray();
      res.send(result);
    });

    app.get("/rider/delivery-per-day", async (req, res) => {
      const email = req.query.email;
      // aggregate on parcel
      const pipeline = [
        {
          $match: {
            rider_email: email,
            delivery_status: "parcel-delivered",
          },
        },
        {
          $lookup: {
            from: "trackings",
            localField: "tracking_id",
            foreignField: "tracking_id",
            as: "parcel_trackings",
          },
        },
        {
          $unwind: "$parcel_trackings",
        },
        {
          $match: {
            "parcel_trackings.status": "parcel-delivered",
          },
        },
        {
          // convert timestamp to YYYY-MM-DD string
          $addFields: {
            deliveryDay: {
              $dateToString: {
                format: "%Y-%m-%d",
                date: { $toDate: "$parcel_trackings.created_at" },
              },
            },
          },
        },
        {
          // group by date
          $group: {
            _id: "$deliveryDay",
            deliveredCount: { $sum: 1 },
          },
        },
      ];
      const result = await parcelsCollection.aggregate(pipeline).toArray();
      res.send(result);
    });

    app.post("/riders", async (req, res) => {
      const rider = req.body;
      rider.status = "pending";
      rider.created_at = new Date().toISOString();
      const result = await ridersCollection.insertOne(rider);
      res.send(result);
    });

    app.patch("/riders/:id", verifyFBToken, verifyAdmin, async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const status = req.body.status;
      const updatedDoc = {
        $set: {
          status: status,
          work_status: "available",
        },
      };
      const result = await ridersCollection.updateOne(query, updatedDoc);
      if (status === "approved") {
        const email = req.body.email;
        const userQuery = { email };
        const updateInfo = {
          $set: {
            role: "rider",
          },
        };
        const updatedUser = await usersCollection.updateOne(
          userQuery,
          updateInfo
        );
      }
      res.send(result);
    });

    // Send a ping to confirm a successful connection
    // await client.db("admin").command({ ping: 1 });
    // console.log(
    //   "Pinged your deployment. You successfully connected to MongoDB!"
    // );
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
};
run().catch(console.dir);

app.listen(port, () => {
  console.log(`Zap-Shift app listening on port ${port}`);
});
