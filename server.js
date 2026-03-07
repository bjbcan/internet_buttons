require('dotenv').config();
const express = require('express');
const axios = require('axios');
const https = require('https');
const crypto = require('crypto');
const path = require('path');

const app = express();
const APP_PORT = process.env.APP_PORT || 3000;
const PIHOLE_API_URL = process.env.PIHOLE_API_URL || 'http://localhost:3001/api';
const BACK_END_URL = process.env.BACK_END_URL || '';
const APP_PASSWORD = process.env.APP_PASSWORD || '';

// In-memory set of valid auth tokens
const validTokens = new Set();

// Configure axios to ignore SSL certificate validation for HTTPS requests
const httpsAgent = new https.Agent({
  rejectUnauthorized: false
});

// Create axios instance with HTTPS agent configured
const axiosInstance = axios.create({
  httpsAgent: httpsAgent
});

// Global variable to store indexed result - accessible by all functions
let indexedResult = {};

// Global variable to store blocking status
let blockingStatus = { blocking: false, timer: 0 };

// Active domain timers: domainId → { timeoutId, reverseEnabled, expiresAt }
const domainTimers = new Map();

// Middleware - CORS headers to allow requests from any origin
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  
  // Handle preflight requests
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json());
app.use(express.static('public'));

// API Routes

// Config endpoint for front-end to get environment variables (no auth required)
app.get('/api/config', (req, res) => {
  res.json({
    APP_PORT: APP_PORT,
    PIHOLE_API_URL: PIHOLE_API_URL,
    authRequired: APP_PASSWORD.length > 0
  });
});

// Login endpoint (no auth required)
app.post('/api/login', (req, res) => {
  if (!APP_PASSWORD) {
    return res.json({ token: '' });
  }
  const { password } = req.body;
  if (password === APP_PASSWORD) {
    const token = crypto.randomBytes(32).toString('hex');
    validTokens.add(token);
    res.json({ token });
  } else {
    res.status(401).json({ error: 'Invalid password' });
  }
});

// Auth middleware for all subsequent /api/* routes
app.use('/api', (req, res, next) => {
  // No password set — skip auth entirely
  if (!APP_PASSWORD) {
    return next();
  }
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace('Bearer ', '');
  if (validTokens.has(token)) {
    return next();
  }
  res.status(401).json({ error: 'Unauthorized' });
});

// Reusable helper to toggle a domain via Pi-hole API
async function toggleDomain(id, enabled) {
  const entry = indexedResult[id];
  if (!entry) throw new Error(`Domain ID ${id} not found in cache`);

  const urlSafeDomain = encodeURIComponent(entry.domain);
  const body = { enabled, comment: entry.comment };
  const url = `${PIHOLE_API_URL}/domains/deny/regex/${urlSafeDomain}`;
  const response = await axiosInstance.put(url, body);
  return response.data;
}

app.post('/api/setDomainStatus', async (req, res) => {
  try {
    if (req.body.id && req.body.enabled !== null) {
      const data = await toggleDomain(req.body.id, req.body.enabled);

      // If a duration (in minutes) was provided, schedule automatic reversal
      const duration = parseInt(req.body.duration);
      if (duration > 0) {
        const domainId = String(req.body.id);
        const reverseEnabled = !req.body.enabled;

        // Clear any existing timer for this domain
        if (domainTimers.has(domainId)) {
          clearTimeout(domainTimers.get(domainId).timeoutId);
          domainTimers.delete(domainId);
        }

        const timeoutId = setTimeout(async () => {
          try {
            await toggleDomain(domainId, reverseEnabled);
            console.log(`Timer expired: domain ${domainId} reverted to enabled=${reverseEnabled}`);
          } catch (err) {
            console.error(`Timer reversal failed for domain ${domainId}:`, err.message);
          }
          domainTimers.delete(domainId);
        }, duration * 60_000);

        domainTimers.set(domainId, {
          timeoutId,
          reverseEnabled,
          expiresAt: Date.now() + duration * 60_000
        });

        console.log(`Timer set: domain ${domainId} will revert to enabled=${reverseEnabled} in ${duration} min`);
      }

      res.json(data);
    }
  } catch (error) {
    console.error('Error setting domain status:', error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to set domain status',
      message: error.message
    });
  }
});

// Return active domain timers with remaining minutes
app.get('/api/getDomainTimers', (req, res) => {
  const timers = {};
  const now = Date.now();
  for (const [domainId, timer] of domainTimers) {
    const remainingMs = timer.expiresAt - now;
    if (remainingMs > 0) {
      timers[String(domainId)] = { remainingMinutes: Math.ceil(remainingMs / 60_000) };
    }
  }
  console.log('getDomainTimers:', JSON.stringify(timers), `(${domainTimers.size} in map)`);
  res.json(timers);
});

// Cancel a single domain timer
app.delete('/api/cancelDomainTimer/:id', (req, res) => {
  const domainId = String(req.params.id);
  if (domainTimers.has(domainId)) {
    clearTimeout(domainTimers.get(domainId).timeoutId);
    domainTimers.delete(domainId);
    console.log(`Timer cancelled for domain ${domainId}`);
    res.json({ success: true });
  } else {
    res.json({ success: false, message: 'No active timer for this domain' });
  }
});

// Cancel all domain timers
app.delete('/api/cancelAllDomainTimers', (req, res) => {
  let count = 0;
  for (const [domainId, timer] of domainTimers) {
    clearTimeout(timer.timeoutId);
    count++;
  }
  domainTimers.clear();
  console.log(`All domain timers cancelled (${count} total)`);
  res.json({ success: true, cancelled: count });
});

app.get('/api/getDomainStatusAll', async (req, res) => {
  try {
    const response = await axiosInstance.get(`${PIHOLE_API_URL}/domains/deny/regex`, {});
    // Update the global indexedResult variable
    indexedResult = response.data.domains.reduce((acc, item) => {
      acc[item.id] = item;
      return acc;
    }, {});
    

    
    // Get num parameter from query, default to 5
    const num = parseInt(req.query.num) || 5;
    
    // Limit the result to first N items
    const items = Object.values(indexedResult).slice(0, num);
    const limitedResult = items.reduce((acc, item) => {
      acc[item.id] = item;
      return acc;
    }, {});
    
    // Output to console
    // console.log(JSON.stringify(indexedResult));

    // Get and store blocking status
    blockingStatus = await getBlockingStatus();
        
    res.json(limitedResult);
  } catch (error) {
    console.error('Error getting domain status all:', error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to get domain status all',
      message: error.message
    });
  }
});

app.get('/api/getBlockingStatus', async (req, res) => {
  try {
    // Get current blocking status
    blockingStatus = await getBlockingStatus();
    res.json(blockingStatus);
  } catch (error) {
    console.error('Error getting blocking status:', error.message);
    res.status(500).json({
      error: 'Failed to get blocking status',
      message: error.message
    });
  }
});

app.post('/api/setBlockingStatus', async (req, res) => {
  try {

    // Get blocking and timer from request body
    const { blocking, timer } = req.body;
    
    // Validate that both arguments are provided
    if (blocking === undefined || timer === undefined) {
      return res.status(400).json({
        error: 'Missing required parameters',
        message: 'Both blocking and timer are required'
      });
    }
    
    // Make POST request to PiHole API
    const response = await axiosInstance.post(`${PIHOLE_API_URL}/dns/blocking`, {
      blocking: blocking,
      timer: blocking === true ? 0 : timer
    });
    
    // Update global blockingStatus variable
    blockingStatus = {
      blocking: blocking === true,
      timer: typeof timer === 'number' ? timer : parseInt(timer) || 0
    };
    
    // console.log("blockingStatus:", blockingStatus);
    // console.log("response.data:", response.data);
    res.json(response.data);
  } catch (error) {
    console.error('Error setting blocking status:', error.message);
    res.status(error.response?.status || 500).json({
      error: 'Failed to set blocking status',
      message: error.message
    });
  }
});

// Function to get blocking status from PiHole API
async function getBlockingStatus() {
  try {
    const response = await axiosInstance.get(`${PIHOLE_API_URL}/dns/blocking`);
    
    // Extract blocking and timer from response
    // API returns blocking as a string: "enabled", "disabled", "failed", or "unknown"
    // Map "enabled" to true, all others to false
    const blockingString = response.data.blocking || '';
    const blocking = blockingString === 'enabled';
    const timer = response.data.timer || 0;
    
    // Store in global variable
    blockingStatus = {
      blocking: blocking,
      timer: typeof timer === 'number' ? timer : parseInt(timer) || 0
    };
    // console.log("blockingStatus:", blockingStatus);
    return blockingStatus;
  } catch (error) {
    console.error('Error getting blocking status:', error.message);
    // Return current blockingStatus on error
    return blockingStatus;
  }
}

// Serve front-end
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Startup check: verify API connection before starting server
async function startupCheck() {
  try {
    console.log('Checking API connection...');
    const response = await axiosInstance.get(`${PIHOLE_API_URL}/info/client`);
    
    // Verify we got a valid JSON response
    if (response.data && typeof response.data === 'object') {
      console.log('PIHOLE API connection verified. Starting server...');
      return true;
    } else {
      console.error('Error: Invalid JSON response from API');
      return false;
    }
  } catch (error) {
    console.error('Error: Failed to connect to PIHOLE API:', error.message);
    if (error.response) {
      console.error('Response status:', error.response.status);
      console.error('Response data:', error.response.data);
    }
    return false;
  }
}

// Start server after API check
startupCheck().then((success) => {
  if (success) {
    app.listen(APP_PORT, () => {
      console.log(`Server running on http://localhost:${APP_PORT}`);
      console.log(`PIHOLE API URL: ${PIHOLE_API_URL}`);
    });
  } else {
    console.error('Startup check failed. Exiting...');
    process.exit(1);
  }
});

