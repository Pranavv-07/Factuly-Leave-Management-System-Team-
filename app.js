var createError = require('http-errors');
var express = require('express');
var path = require('path');
var cookieParser = require('cookie-parser');
var logger = require('morgan');
const cors = require('cors');
const { MongoClient } = require('mongodb');
var indexRouter = require('./routes/index');
var usersRouter = require('./routes/users');
const fs = require('fs');

var app = express();

// Helper: regenerate seed.js from current DB state
async function syncSeedFile() {
  try {
    const employees = await db.collection('employees').find({}, { projection: { _id: 0 } }).sort({ emp_id: 1 }).toArray();
    const rows = employees.map(emp => {
      const e = (v) => String(v || '').replace(/"/g, '\\"');
      return `  { emp_id: ${emp.emp_id}, name: "${e(emp.name)}", role: "${e(emp.role)}", email: "${e(emp.email)}", password: "${e(emp.password)}", gender: "${e(emp.gender)}", joiningDate: "${e(emp.joiningDate)}", department: "${e(emp.department)}", phone: "${e(emp.phone)}", reportsTo: "${e(emp.reportsTo)}", photoUrl: "${e(emp.photoUrl)}" }`;
    });
    const content = `db = db.getSiblingDB('collegeDB');

// Drop existing collection to avoid duplicates
db.employees.drop();

db.employees.insertMany([
${rows.join(',\n')},
]);

print("Inserted " + db.employees.countDocuments() + " employees.");
`;
    fs.writeFileSync(path.join(__dirname, 'seed.js'), content, 'utf8');
  } catch (err) {
    console.error('syncSeedFile error:', err.message);
  }
}

// --- MongoDB Connection ---
const MONGO_URI = 'mongodb://localhost:27017';
const DB_NAME   = 'collegeDB';
let db; // Will hold the connected database instance

MongoClient.connect(MONGO_URI) // Use the new URL parser and unified topology
  .then(client => {
    db = client.db(DB_NAME);
    console.log('Connected to MongoDB:', DB_NAME);
  })
  .catch(err => {
    console.error('MongoDB connection failed:', err.message);
  });

// view engine setup
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'jade');

app.use(cors());
app.use(logger('dev')); 
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public'))); // Serve static files from 'public' directory

app.use('/', indexRouter);
app.use('/users', usersRouter);

// --- LOGIN ROUTE ---
// Username = employee email address; Admin is a special hardcoded account
app.post('/check-login', async function(req, res) {
  console.log('Login Attempt:', req.body);
  const user = req.body.user;
  const pass = req.body.pass;

  // Special hardcoded Admin account
  if (user === 'Admin' && pass === '1234') {
    return res.status(200).json({ name: 'Administrator', role: 'Admin', email: '' }); // Admin has no email or gender
  }

  try {
    const employee = await db.collection('employees').findOne({ email: user, password: pass });
    if (employee) {
      return res.status(200).json({ name: employee.name, role: employee.role, email: employee.email, gender: employee.gender || '', joiningDate: employee.joiningDate || '', photoUrl: employee.photoUrl || '' });
    }
    return res.status(400).json({ message: 'Invalid credentials' });
  } catch (err) {
    console.error('DB error during login:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// --- GET ALL EMPLOYEES ROUTE ---
app.get('/get-employees', async function(req, res) {
  try {
    const employees = await db.collection('employees').find({}, { projection: { _id: 0 } }).toArray();
    return res.status(200).json(employees);
  } catch (err) {
    console.error('DB error fetching employees:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// --- UPDATE EMPLOYEE ROUTE ---
app.post('/update-employee', async function(req, res) {
  const { emp_id, name, role, email, password, gender, joiningDate, department, phone, reportsTo } = req.body;
  try {
    await db.collection('employees').updateOne(
      { emp_id: emp_id },
      { $set: { name, role, email, password, gender, joiningDate, department, phone, reportsTo } }
    );
    await syncSeedFile();
    return res.status(200).json({ message: 'Updated successfully' });
  } catch (err) {
    console.error('DB error updating employee:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// --- HELPER: get the half-year period boundaries for a given date ---
function getHalfYearBounds(dateStr) {
  const d = new Date(dateStr);
  const year = d.getFullYear();
  const month = d.getMonth(); // 0-indexed
  if (month < 6) {
    // Jan–Jun
    return { start: `${year}-01-01`, end: `${year}-06-30` };
  } else {
    // Jul–Dec
    return { start: `${year}-07-01`, end: `${year}-12-31` };
  }
}

// --- GET CL BALANCE ROUTE ---
app.post('/get-cl-balance', async function(req, res) {
  const { email, date } = req.body;
  try {
    const { start, end } = getHalfYearBounds(date || new Date().toISOString().split('T')[0]);
    const result = await db.collection('leaves').aggregate([
      { $match: { emp_email: email, type: 'Casual Leave', status: { $ne: 'Rejected' },
          from: { $gte: start, $lte: end } } },
      { $group: { _id: null, total: { $sum: '$durationDays' } } }
    ]).toArray();
    const usedDays = result.length ? result[0].total : 0;
    const totalAllowed = 6;
    const remaining = Math.max(0, totalAllowed - usedDays);
    return res.status(200).json({ used: usedDays, remaining, total: totalAllowed, period: `${start} to ${end}` });
  } catch (err) {
    return res.status(500).json({ message: 'Server error' });
  }
});

// --- GET LEAVE SUMMARY (balance + breakdown) ---
app.post('/get-leave-summary', async function(req, res) {
  const { email } = req.body;
  try {
    const today = new Date().toISOString().split('T')[0];
    const { start, end } = getHalfYearBounds(today);
    // CL balance this half-year
    const clResult = await db.collection('leaves').aggregate([
      { $match: { emp_email: email, type: 'Casual Leave', status: { $ne: 'Rejected' }, from: { $gte: start, $lte: end } } },
      { $group: { _id: null, total: { $sum: '$durationDays' } } }
    ]).toArray();
    const clUsed = clResult.length ? clResult[0].total : 0;
    // Used days per leave type
    const typeResult = await db.collection('leaves').aggregate([
      { $match: { emp_email: email, status: { $ne: 'Rejected' } } },
      { $group: { _id: '$type', days: { $sum: '$durationDays' }, count: { $sum: 1 } } }
    ]).toArray();
    // Status counts
    const statusResult = await db.collection('leaves').aggregate([
      { $match: { emp_email: email } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]).toArray();
    const statusMap = {};
    statusResult.forEach(s => { statusMap[s._id] = s.count; });
    return res.status(200).json({
      cl: { used: clUsed, remaining: Math.max(0, 6 - clUsed), total: 6, period: `${start} to ${end}` },
      byType: typeResult,
      status: { approved: statusMap['Approved'] || 0, pending: statusMap['Pending'] || 0, rejected: statusMap['Rejected'] || 0 }
    });
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// --- APPLY LEAVE ROUTE ---
app.post('/apply-leave', async function(req, res) {
  const { user, email, type, isHalfDay, session, from, to, duration, substitutions, reason } = req.body;
  try {
    // CL balance: 6 per half-year (Jan–Jun or Jul–Dec), excess = LOP @ ₹2000/day
    let isLOP = false;
    let lopDays = 0;
    let lopAmount = 0;

    const durationDays = isHalfDay ? 0.5 : (() => {
      const d1 = new Date(from), d2 = new Date(to);
      return Math.ceil(Math.abs(d2 - d1) / (1000*60*60*24)) + 1;
    })();

    if (type === 'Casual Leave') {
      const { start, end } = getHalfYearBounds(from);
      const usedResult = await db.collection('leaves').aggregate([
        { $match: { emp_email: email, type: 'Casual Leave', status: { $ne: 'Rejected' },
            from: { $gte: start, $lte: end } } },
        { $group: { _id: null, total: { $sum: '$durationDays' } } }
      ]).toArray();
      const usedDays = usedResult.length ? usedResult[0].total : 0;
      const freeDaysLeft = Math.max(0, 6 - usedDays);
      lopDays = Math.max(0, durationDays - freeDaysLeft);
      if (lopDays > 0) { isLOP = true; lopAmount = lopDays * 2000; }
    }

    // Academic leave = never LOP
    if (type === 'Academic') { isLOP = false; lopDays = 0; lopAmount = 0; }

    const leave = {
      emp_name: user, emp_email: email, type, isHalfDay: !!isHalfDay,
      session: session || 'Full Day', from, to,
      duration, durationDays, substitutions: substitutions || [],
      reason, status: 'Pending',
      isLOP, lopDays, lopAmount,
      submittedAt: new Date()
    };

    const result = await db.collection('leaves').insertOne(leave);
    return res.status(200).json({ message: 'Leave applied successfully!', isLOP, lopDays, id: result.insertedId });
  } catch (err) {
    console.error('Apply leave error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// --- GET MY LEAVES ---
app.post('/get-my-leaves', async function(req, res) {
  try {
    const leaves = await db.collection('leaves')
      .find({ emp_email: req.body.email })
      .sort({ submittedAt: -1 }).toArray();
    return res.status(200).json(leaves);
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// --- GET PENDING LEAVES (HOD) ---
app.get('/get-pending-leaves', async function(req, res) {
  try {
    const query = { status: 'Pending' };
    // Exclude the HOD's own leave from their own approval queue
    if (req.query.excludeEmail) {
      query.emp_email = { $ne: req.query.excludeEmail };
    }
    const leaves = await db.collection('leaves')
      .find(query).sort({ submittedAt: 1 }).toArray();
    return res.status(200).json(leaves);
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// --- UPDATE LEAVE STATUS (Approve / Reject) ---
app.post('/update-leave-status', async function(req, res) {
  const { ObjectId } = require('mongodb');
  const { leaveId, status } = req.body;
  try {
    await db.collection('leaves').updateOne(
      { _id: new ObjectId(leaveId) },
      { $set: { status, decidedAt: new Date() } }
    );
    return res.status(200).json({ message: `Leave ${status}` });
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// --- TODAY ABSENT DASHBOARD (Admin) ---
app.get('/get-today-absent', async function(req, res) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const absent = await db.collection('leaves').find({
      status: 'Approved', from: { $lte: today }, to: { $gte: today }
    }).toArray();
    return res.status(200).json(absent);
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// --- HOD STATS ---
app.get('/get-hod-stats', async function(req, res) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const [pending, approvedMonth, onLeaveToday] = await Promise.all([
      db.collection('leaves').countDocuments({ status: 'Pending' }),
      db.collection('leaves').countDocuments({ status: 'Approved',
        decidedAt: { $gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) } }),
      db.collection('leaves').countDocuments({ status: 'Approved', from: { $lte: today }, to: { $gte: today } })
    ]);
    return res.status(200).json({ pending, approvedMonth, onLeaveToday });
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// --- ADD EMPLOYEE ROUTE ---
app.post('/add-employee', async function(req, res) {
  const { name, email, role, department, designation, gender, reportsTo, emp_id_str, phone, joiningDate, password, photoUrl } = req.body;
  try {
    const lastEmp = await db.collection('employees').find().sort({ emp_id: -1 }).limit(1).toArray();
    const newId = lastEmp.length ? lastEmp[0].emp_id + 1 : 1;
    await db.collection('employees').insertOne({
      emp_id: newId, name, email, role: role || designation || 'Assistant Professor',
      department: department || 'Computer Science (CSE)',
      designation, gender: gender || '', reportsTo, phone, joiningDate, password,
      photoUrl: photoUrl || ''
    });
    await syncSeedFile();
    return res.status(200).json({ message: 'Employee added!', emp_id: newId });
  } catch (err) {
    console.error('Add employee error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
});

// --- GET LOP RECORDS (Admin) ---
app.get('/get-lop-records', async function(req, res) {
  try {
    const records = await db.collection('leaves')
      .find({ isLOP: true, status: { $ne: 'Rejected' } })
      .sort({ submittedAt: -1 }).toArray();
    return res.status(200).json(records);
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

// ── Testing utilities ─────────────────────────────────────────────────────
app.post('/delete-leave', async (req, res) => {
  try {
    const { ObjectId } = require('mongodb');
    const { leaveId } = req.body;
    await db.collection('leaves').deleteOne({ _id: new ObjectId(leaveId) });
    return res.status(200).json({ message: 'Deleted' });
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

app.post('/reset-leaves', async (req, res) => {
  try {
    await db.collection('leaves').deleteMany({});
    return res.status(200).json({ message: 'All leave records cleared' });
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

app.get('/get-all-leaves', async (req, res) => {
  try {
    const leaves = await db.collection('leaves').find({}).sort({ submittedAt: -1 }).toArray();
    return res.status(200).json(leaves);
  } catch (err) { return res.status(500).json({ message: 'Server error' }); }
});

app.listen(4000, () => {
  console.log('server is running at port 4000');
});

// catch 404 and forward to error handler
app.use(function(req, res, next) {
  next(createError(404));
});

// error handler
app.use(function(err, req, res, next) {
  res.locals.message = err.message;
  res.locals.error = req.app.get('env') === 'development' ? err : {};
  res.status(err.status || 500);
  res.render('error');
});

module.exports = app;