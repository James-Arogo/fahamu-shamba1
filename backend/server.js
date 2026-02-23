import express from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import sqlite3 from 'sqlite3';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import recommendationEngine from './recommendation-engine.js';
import demoData from './demo-data.js';
import adminRoutes from './admin-routes.js';
import farmerRoutes from './farmer-routes.js';
import farmerProfileRoutes from './farmer-profile-routes.js';
import * as adminDB from './admin-database.js';
import * as farmerDB from './farmer-module.js';
import * as farmerProfileDB from './farmer-profile-dashboard.js';
import { securityHeaders, sanitizeInput, logAPICall } from './admin-middleware.js';
import { initializeEmailService } from './email-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Enhanced CORS configuration
app.use(cors({
  origin: process.env.NODE_ENV === 'production' 
    ? process.env.ALLOWED_ORIGINS?.split(',') || true 
    : true,
  credentials: true
}));

app.get('/market-trends.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'market-trends.html'));
});

app.get('/dashboard', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

// Add security headers
app.use(securityHeaders);

// Add sanitization middleware
app.use(sanitizeInput);

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Serve admin dashboard
app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin-dashboard.html'));
});

// Farmer Profile Dashboard
app.get('/farmer-profile-dashboard', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'farmer-profile-dashboard.html'));
});

// Initialize email service
console.log('📧 Initializing email service...');
initializeEmailService();

// Initialize database with error handling
const db = new sqlite3.Database('./fahamu_shamba.db', (err) => {
  if (err) {
    console.error('Error opening database:', err.message);
  } else {
    console.log('✅ Connected to SQLite database');
    initializeDatabase();
  }
});

// Lightweight promise helpers for sqlite
const dbAsync = {
  run: (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.run(sql, params, function(err) {
        if (err) return reject(err);
        resolve(this);
      });
    }),
  get: (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.get(sql, params, (err, row) => {
        if (err) return reject(err);
        resolve(row);
      });
    }),
  all: (sql, params = []) =>
    new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    })
};

const SUPPORTED_LANGUAGES = ['english', 'swahili', 'luo'];

const normalizeLanguage = (language = 'english') => {
  const lang = (language || '').toString().toLowerCase();
  return SUPPORTED_LANGUAGES.includes(lang) ? lang : 'english';
};

const normalizePhoneNumber = (phoneNumber) => {
  if (!phoneNumber) return null;
  return phoneNumber.toString().replace(/\s+/g, '');
};

// Safaricom Configuration
const safaricomConfig = {
  consumerKey: process.env.SAFARICOM_CONSUMER_KEY,
  consumerSecret: process.env.SAFARICOM_CONSUMER_SECRET,
  shortcode: process.env.SAFARICOM_SHORTCODE,
  senderId: process.env.SAFARICOM_SENDER_ID || process.env.SAFARICOM_SHORTCODE,
  baseUrl: process.env.SAFARICOM_BASE_URL || 'https://sandbox.safaricom.co.ke'
};

const isSafaricomConfigured = () =>
  !!(safaricomConfig.consumerKey && safaricomConfig.consumerSecret && safaricomConfig.shortcode);

const formatPhoneForSms = (phoneNumber) => {
  if (!phoneNumber) return null;
  let digits = phoneNumber.toString().replace(/\D/g, '');

  if (digits.startsWith('0')) {
    digits = `254${digits.slice(1)}`;
  } else if (digits.startsWith('7') && digits.length === 9) {
    digits = `254${digits}`;
  } else if (digits.startsWith('254') && digits.length === 12) {
    // already correct
  } else if (digits.startsWith('254') && digits.length > 12) {
    digits = digits.slice(0, 12);
  }

  if (!digits.startsWith('254') || digits.length !== 12) {
    return null;
  }

  return `+${digits}`;
};

const safaricomTokenCache = {
  token: null,
  expiry: 0
};

async function getSafaricomAccessToken() {
  if (!isSafaricomConfigured()) {
    throw new Error('Safaricom SMS credentials not configured');
  }

  if (safaricomTokenCache.token && safaricomTokenCache.expiry > Date.now()) {
    return safaricomTokenCache.token;
  }

  const credentials = Buffer.from(`${safaricomConfig.consumerKey}:${safaricomConfig.consumerSecret}`).toString('base64');
  const response = await fetch(`${safaricomConfig.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: {
      Authorization: `Basic ${credentials}`
    }
  });

  if (!response.ok) {
    throw new Error(`Safaricom OAuth error (${response.status})`);
  }

  const data = await response.json();
  const expiresInMs = (parseInt(data.expires_in, 10) || 3599) * 1000;
  safaricomTokenCache.token = data.access_token;
  safaricomTokenCache.expiry = Date.now() + expiresInMs - 30000; // refresh 30s early

  return safaricomTokenCache.token;
}

async function sendSafaricomSms(phoneNumber, message) {
  if (!isSafaricomConfigured()) {
    return {
      queued: false,
      channel: 'safaricom_sms',
      reason: 'Safaricom SMS not configured'
    };
  }

  const msisdn = formatPhoneForSms(phoneNumber);

  if (!msisdn) {
    return {
      queued: false,
      channel: 'safaricom_sms',
      reason: 'Invalid phone number format'
    };
  }

  try {
    const token = await getSafaricomAccessToken();
    const response = await fetch(`${safaricomConfig.baseUrl}/sms/v1/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        shortcode: safaricomConfig.shortcode,
        senderId: safaricomConfig.senderId,
        message,
        recipient: msisdn,
        bulkSMSMode: 0,
        enqueue: 0
      })
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Safaricom SMS error (${response.status}): ${errorBody}`);
    }

    const result = await response.json().catch(() => ({}));

    return {
      queued: true,
      channel: 'safaricom_sms',
      reference: result?.messageId || result?.ConversationID || null
    };
  } catch (error) {
    console.error('Safaricom SMS error:', error.message);
    return {
      queued: false,
      channel: 'safaricom_sms',
      reason: error.message
    };
  }
}

// ==================== TWILIO SMS CONFIGURATION ====================
// Twilio works on localhost! You just need:
// 1. Install Twilio SDK: npm install twilio
// 2. Get credentials from https://console.twilio.com/
// 3. For webhooks (if needed), use ngrok: npx ngrok http 5000

const twilioConfig = {
  accountSid: process.env.TWILIO_ACCOUNT_SID,
  authToken: process.env.TWILIO_AUTH_TOKEN,
  fromNumber: process.env.TWILIO_PHONE_NUMBER // E.164 format: +1234567890
};

const isTwilioConfigured = () =>
  !!(twilioConfig.accountSid && twilioConfig.authToken && twilioConfig.fromNumber);

// Format phone number for Twilio (E.164 format)
const formatPhoneForTwilio = (phoneNumber) => {
  if (!phoneNumber) return null;
  let digits = phoneNumber.toString().replace(/\D/g, '');

  // Convert Kenyan format to international
  if (digits.startsWith('0')) {
    digits = `254${digits.slice(1)}`;
  } else if (digits.startsWith('7') && digits.length === 9) {
    digits = `254${digits}`;
  } else if (digits.startsWith('254') && digits.length === 12) {
    // already correct
  } else if (digits.startsWith('254') && digits.length > 12) {
    digits = digits.slice(0, 12);
  }

  if (!digits.startsWith('254') || digits.length !== 12) {
    return null;
  }

  return `+${digits}`;
};

async function sendTwilioSms(phoneNumber, message) {
  if (!isTwilioConfigured()) {
    return {
      queued: false,
      channel: 'twilio_sms',
      reason: 'Twilio SMS not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER'
    };
  }

  // Dynamically import Twilio (works even if not installed)
  let twilioClient;
  try {
    const twilioModule = await import('twilio');
    // Twilio exports as default in ESM
    const Twilio = twilioModule.default;
    twilioClient = Twilio(twilioConfig.accountSid, twilioConfig.authToken);
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      return {
        queued: false,
        channel: 'twilio_sms',
        reason: 'Twilio SDK not installed. Run: npm install twilio'
      };
    }
    console.error('Failed to initialize Twilio:', error.message);
    return {
      queued: false,
      channel: 'twilio_sms',
      reason: `Twilio initialization failed: ${error.message}`
    };
  }

  const msisdn = formatPhoneForTwilio(phoneNumber);

  if (!msisdn) {
    return {
      queued: false,
      channel: 'twilio_sms',
      reason: 'Invalid phone number format. Expected: 07XX, 7XX, or +2547XX'
    };
  }

  try {
    const result = await twilioClient.messages.create({
      body: message,
      from: twilioConfig.fromNumber,
      to: msisdn
    });

    console.log(`Twilio SMS sent successfully. SID: ${result.sid}, Status: ${result.status}`);
    
    return {
      queued: true,
      channel: 'twilio_sms',
      reference: result.sid,
      status: result.status
    };
  } catch (error) {
    console.error('Twilio SMS error:', error.message);
    return {
      queued: false,
      channel: 'twilio_sms',
      reason: error.message || 'Failed to send SMS via Twilio'
    };
  }
}

// ==================== UNIFIED SMS NOTIFICATION ====================
// Choose SMS provider: 'safaricom', 'twilio', or 'auto' (tries both)
const SMS_PROVIDER = process.env.SMS_PROVIDER || 'auto';

const sendRecommendationNotification = async (phoneNumber, recommendation) => {
  if (!phoneNumber) {
    return {
      queued: false,
      channel: 'none',
      reason: 'Phone number not supplied'
    };
  }

  const message = [
    'Fahamu Shamba Recommendation:',
    `${recommendation.crop.toUpperCase()} suits ${recommendation.subCounty} (${recommendation.season}).`,
    `Confidence ${recommendation.confidence}%.`,
    recommendation.reason
  ].join(' ');

  // Auto mode: try Twilio first (better for localhost), then Safaricom
  if (SMS_PROVIDER === 'auto') {
    // Try Twilio first (works on localhost)
    if (isTwilioConfigured()) {
      const twilioResult = await sendTwilioSms(phoneNumber, message);
      if (twilioResult.queued) {
        return twilioResult;
      }
      console.log('Twilio failed, trying Safaricom...', twilioResult.reason);
    }
    
    // Fallback to Safaricom
    if (isSafaricomConfigured()) {
      return await sendSafaricomSms(phoneNumber, message);
    }
    
    return {
      queued: false,
      channel: 'none',
      reason: 'No SMS provider configured. Set up Twilio or Safaricom credentials.'
    };
  }
  
  // Explicit provider selection
  if (SMS_PROVIDER === 'twilio') {
    return await sendTwilioSms(phoneNumber, message);
  }
  
  if (SMS_PROVIDER === 'safaricom') {
    return await sendSafaricomSms(phoneNumber, message);
  }
  
  return {
    queued: false,
    channel: 'none',
    reason: `Unknown SMS provider: ${SMS_PROVIDER}. Use 'safaricom', 'twilio', or 'auto'`
  };
};

// Initialize database tables
function initializeDatabase() {
  db.serialize(() => {
    // Initialize admin database
    adminDB.initializeAdminDatabase(db, dbAsync);

    // Initialize farmer database
    // farmerDB.initializeFarmerDatabase(db);  // Commented - conflicts with farmers table schema in server.js

    // Initialize enhanced farmer profile database
    farmerProfileDB.initializeEnhancedFarmerDatabase(db);

    // Create tables with correct schema
    db.run(`CREATE TABLE IF NOT EXISTS farmers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone_number TEXT UNIQUE,
      sub_county TEXT,
      soil_type TEXT,
      preferred_language TEXT DEFAULT 'english',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`, (err) => {
      if (err) console.error('Error creating farmers table:', err);
      else console.log('Farmers table ready');
    });

    db.run(`CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      farmer_id INTEGER,
      phone_number TEXT,
      sub_county TEXT,
      soil_type TEXT,
      season TEXT,
      predicted_crop TEXT,
      confidence INTEGER,
      reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(farmer_id) REFERENCES farmers(id)
    )`, (err) => {
      if (err) console.error('Error creating predictions table:', err);
      else console.log('Predictions table ready');
    });

    db.run(`CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prediction_id INTEGER,
      phone_number TEXT,
      is_helpful BOOLEAN,
      comments TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(prediction_id) REFERENCES predictions(id)
    )`, (err) => {
      if (err) console.error('Error creating feedback table:', err);
      else console.log('Feedback table ready');
    });

    // Helpful indexes for faster lookups
    db.run(`CREATE INDEX IF NOT EXISTS idx_predictions_phone ON predictions(phone_number)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_predictions_created ON predictions(created_at)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_feedback_prediction ON feedback(prediction_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_farmers_phone ON farmers(phone_number)`);
  });
}

// Input validation middleware
const validatePredictionInput = (req, res, next) => {
  const { subCounty, soilType, season, phoneNumber } = req.body;
  
  const validSubCounties = ['bondo', 'ugunja', 'yala', 'gem', 'alego'];
  const validSoilTypes = ['sandy', 'clay', 'loam'];
  const validSeasons = ['long_rains', 'short_rains', 'dry'];
  
  if (!subCounty || !validSubCounties.includes(subCounty.toLowerCase())) {
    return res.status(400).json({
      success: false,
      message: 'Invalid sub-county. Must be one of: bondo, ugunja, yala, gem, alego'
    });
  }
  
  if (!soilType || !validSoilTypes.includes(soilType.toLowerCase())) {
    return res.status(400).json({
      success: false,
      message: 'Invalid soil type. Must be one of: sandy, clay, loam'
    });
  }
  
  if (!season || !validSeasons.includes(season.toLowerCase())) {
    return res.status(400).json({
      success: false,
      message: 'Invalid season. Must be one of: long_rains, short_rains, dry'
    });
  }
  
  next();
};

// ==================== WEATHER API CONFIGURATION ====================
const WEATHER_BASE_URL = 'https://api.open-meteo.com/v1';

const subCountyCoordinates = {
  'bondo': { lat: -0.2386, lon: 34.2699 },
  'ugunja': { lat: -0.2833, lon: 34.2833 },
  'yala': { lat: -0.1000, lon: 34.5333 },
  'gem': { lat: -0.0833, lon: 34.4833 },
  'alego': { lat: -0.1667, lon: 34.3667 }
};

// Current weather endpoint
app.get('/api/weather/current/:subcounty', async (req, res) => {
  try {
    const subcounty = req.params.subcounty.toLowerCase();
    const coords = subCountyCoordinates[subcounty];
    
    if (!coords) {
      return res.status(404).json({ 
        success: false,
        error: 'Sub-county not found. Available sub-counties: bondo, ugunja, yala, gem, alego' 
      });
    }

    const response = await fetch(
      `${WEATHER_BASE_URL}/forecast?latitude=${coords.lat}&longitude=${coords.lon}&current=temperature_2m,relative_humidity_2m,precipitation,rain,showers,weather_code,wind_speed_10m,wind_direction_10m&timezone=Africa/Nairobi`
    );
    
    if (!response.ok) {
      throw new Error(`Weather API responded with status: ${response.status}`);
    }
    
    const data = await response.json();
    
    if (!data.current) {
      throw new Error('Weather data not available from API');
    }

    const weatherData = {
      location: subcounty.charAt(0).toUpperCase() + subcounty.slice(1),
      temperature: Math.round(data.current.temperature_2m),
      humidity: data.current.relative_humidity_2m,
      precipitation: data.current.precipitation,
      rain: data.current.rain,
      showers: data.current.showers,
      weather_code: data.current.weather_code,
      wind_speed: data.current.wind_speed_10m,
      wind_direction: data.current.wind_direction_10m,
      description: getWeatherDescription(data.current.weather_code),
      icon: getWeatherIcon(data.current.weather_code),
      timestamp: new Date(data.current.time),
      alerts: checkWeatherAlerts(data.current)
    };

    res.json({
      success: true,
      data: weatherData,
      last_updated: new Date().toISOString()
    });

  } catch (error) {
    console.error('Weather API error:', error);
    res.json({
      success: true,
      data: getMockWeatherData(req.params.subcounty),
      last_updated: new Date().toISOString(),
      note: 'Using fallback data due to API unavailability'
    });
  }
});

// 7-day forecast endpoint
app.get('/api/weather/forecast/:subcounty', async (req, res) => {
  try {
    const subcounty = req.params.subcounty.toLowerCase();
    const coords = subCountyCoordinates[subcounty];
    
    if (!coords) {
      return res.status(404).json({ 
        success: false,
        error: 'Sub-county not found' 
      });
    }

    const response = await fetch(
      `${WEATHER_BASE_URL}/forecast?latitude=${coords.lat}&longitude=${coords.lon}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,rain_sum,precipitation_hours,wind_speed_10m_max&timezone=Africa/Nairobi&forecast_days=7`
    );
    
    if (!response.ok) {
      throw new Error(`Forecast API responded with status: ${response.status}`);
    }
    
    const data = await response.json();
    
    if (!data.daily) {
      throw new Error('Forecast data not available from API');
    }

    const forecastData = processOpenMeteoForecast(data.daily, subcounty);

    res.json({
      success: true,
      data: forecastData,
      location: subcounty.charAt(0).toUpperCase() + subcounty.slice(1),
      last_updated: new Date().toISOString()
    });

  } catch (error) {
    console.error('Forecast API error:', error);
    res.json({
      success: true,
      data: getMockForecastData(req.params.subcounty),
      last_updated: new Date().toISOString(),
      note: 'Using fallback data due to API unavailability'
    });
  }
});

// Weather summary endpoint
app.get('/api/weather/summary/:subcounty', async (req, res) => {
  try {
    const subcounty = req.params.subcounty.toLowerCase();
    
    if (!subCountyCoordinates[subcounty]) {
      return res.status(404).json({ 
        success: false,
        error: 'Sub-county not found' 
      });
    }

    const [currentResponse, forecastResponse] = await Promise.all([
      fetch(`${WEATHER_BASE_URL}/forecast?latitude=${subCountyCoordinates[subcounty].lat}&longitude=${subCountyCoordinates[subcounty].lon}&current=temperature_2m,relative_humidity_2m,precipitation,rain,weather_code,wind_speed_10m&timezone=Africa/Nairobi`),
      fetch(`${WEATHER_BASE_URL}/forecast?latitude=${subCountyCoordinates[subcounty].lat}&longitude=${subCountyCoordinates[subcounty].lon}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,rain_sum&timezone=Africa/Nairobi&forecast_days=3`)
    ]);

    if (!currentResponse.ok || !forecastResponse.ok) {
      throw new Error('Weather API responded with error');
    }

    const currentData = await currentResponse.json();
    const forecastData = await forecastResponse.json();

    if (!currentData.current || !forecastData.daily) {
      throw new Error('Incomplete weather data received');
    }

    const summary = {
      current: {
        temperature: Math.round(currentData.current.temperature_2m),
        description: getWeatherDescription(currentData.current.weather_code),
        icon: getWeatherIcon(currentData.current.weather_code),
        humidity: currentData.current.relative_humidity_2m,
        wind_speed: currentData.current.wind_speed_10m,
        precipitation: currentData.current.precipitation
      },
      forecast: processOpenMeteoForecast(forecastData.daily, subcounty).slice(0, 3),
      alerts: checkWeatherAlerts(currentData.current)
    };

    res.json({
      success: true,
      data: summary,
      last_updated: new Date().toISOString()
    });

  } catch (error) {
    console.error('Weather summary error:', error);
    res.json({
      success: true,
      data: getMockWeatherSummary(req.params.subcounty),
      last_updated: new Date().toISOString(),
      note: 'Using fallback data due to API unavailability'
    });
  }
});

// ==================== WEATHER HELPER FUNCTIONS ====================
function processOpenMeteoForecast(dailyData, location) {
  if (!dailyData.time || !dailyData.temperature_2m_min || !dailyData.temperature_2m_max) {
    return getMockForecastData(location);
  }
  
  return dailyData.time.map((date, index) => ({
    date: new Date(date),
    temperature: {
      min: Math.round(dailyData.temperature_2m_min[index]),
      max: Math.round(dailyData.temperature_2m_max[index])
    },
    weather_code: dailyData.weather_code[index],
    description: getWeatherDescription(dailyData.weather_code[index]),
    icon: getWeatherIcon(dailyData.weather_code[index]),
    precipitation: dailyData.precipitation_sum[index] || 0,
    rain: dailyData.rain_sum[index] || 0,
    precipitation_hours: dailyData.precipitation_hours ? dailyData.precipitation_hours[index] : 0,
    rain_probability: calculateRainProbability(dailyData.weather_code[index])
  }));
}

function getWeatherDescription(weatherCode) {
  const weatherDescriptions = {
    0: 'Clear sky',
    1: 'Mainly clear',
    2: 'Partly cloudy',
    3: 'Overcast',
    45: 'Fog',
    48: 'Depositing rime fog',
    51: 'Light drizzle',
    53: 'Moderate drizzle',
    55: 'Dense drizzle',
    61: 'Slight rain',
    63: 'Moderate rain',
    65: 'Heavy rain',
    80: 'Slight rain showers',
    81: 'Moderate rain showers',
    82: 'Violent rain showers',
    95: 'Thunderstorm',
    96: 'Thunderstorm with slight hail',
    99: 'Thunderstorm with heavy hail'
  };
  return weatherDescriptions[weatherCode] || 'Unknown';
}

function getWeatherIcon(weatherCode) {
  const weatherIcons = {
    0: '☀️',  // Clear sky
    1: '🌤️',  // Mainly clear
    2: '⛅',  // Partly cloudy
    3: '☁️',  // Overcast
    45: '🌫️', // Fog
    48: '🌫️', // Fog
    51: '🌦️', // Light drizzle
    53: '🌦️', // Moderate drizzle
    55: '🌧️', // Dense drizzle
    61: '🌦️', // Slight rain
    63: '🌧️', // Moderate rain
    65: '🌧️', // Heavy rain
    80: '🌦️', // Rain showers
    81: '🌧️', // Rain showers
    82: '⛈️',  // Violent rain showers
    95: '⛈️',  // Thunderstorm
    96: '⛈️',  // Thunderstorm with hail
    99: '⛈️'   // Thunderstorm with hail
  };
  return weatherIcons[weatherCode] || '🌈';
}

function calculateRainProbability(weatherCode) {
  const rainCodes = [51, 53, 55, 61, 63, 65, 80, 81, 82, 95, 96, 99];
  return rainCodes.includes(weatherCode) ? 70 : 
         weatherCode === 2 ? 20 : 
         weatherCode === 3 ? 30 : 10;
}

function checkWeatherAlerts(current) {
  const alerts = [];
  
  if (!current) return alerts;
  
  // Check for extreme temperatures
  if (current.temperature_2m > 35) {
    alerts.push({
      type: 'high_temperature',
      message: 'High temperature alert: Consider irrigation and shading',
      severity: 'warning'
    });
  }
  
  if (current.temperature_2m < 10) {
    alerts.push({
      type: 'low_temperature',
      message: 'Low temperature alert: Protect sensitive crops',
      severity: 'warning'
    });
  }
  
  // Check for heavy rain
  if (current.precipitation > 10) {
    alerts.push({
      type: 'heavy_rain',
      message: 'Heavy rain alert: Ensure proper drainage',
      severity: 'warning'
    });
  }
  
  return alerts;
}

// Mock data for fallback
function getMockWeatherData(subcounty) {
  const baseTemp = 25 + Math.random() * 5;
  return {
    location: subcounty.charAt(0).toUpperCase() + subcounty.slice(1),
    temperature: Math.round(baseTemp),
    humidity: 60 + Math.floor(Math.random() * 20),
    precipitation: Math.random() * 5,
    rain: Math.random() * 2,
    weather_code: Math.random() > 0.7 ? 63 : 1,
    wind_speed: 2 + Math.random() * 5,
    description: Math.random() > 0.7 ? 'Moderate rain' : 'Mainly clear',
    icon: Math.random() > 0.7 ? '🌧️' : '🌤️',
    timestamp: new Date(),
    alerts: []
  };
}

function getMockForecastData(subcounty) {
  const forecast = [];
  const baseDate = new Date();
  
  for (let i = 0; i < 7; i++) {
    const date = new Date(baseDate);
    date.setDate(baseDate.getDate() + i);
    
    forecast.push({
      date: date,
      temperature: {
        min: 18 + Math.floor(Math.random() * 5),
        max: 28 + Math.floor(Math.random() * 5)
      },
      description: i % 3 === 0 ? 'Moderate rain' : 'Partly cloudy',
      icon: i % 3 === 0 ? '🌧️' : '⛅',
      precipitation: i % 3 === 0 ? 5 + Math.random() * 10 : Math.random() * 2,
      rain_probability: i % 3 === 0 ? 70 : 20
    });
  }
  
  return forecast;
}

function getMockWeatherSummary(subcounty) {
  return {
    current: {
      temperature: 27,
      description: 'Partly cloudy',
      icon: '⛅',
      humidity: 65,
      wind_speed: 3.2,
      precipitation: 0.5
    },
    forecast: [
      {
        date: new Date(Date.now() + 86400000),
        temperature: { min: 19, max: 29 },
        description: 'Partly cloudy',
        icon: '⛅',
        rain_probability: 20
      },
      {
        date: new Date(Date.now() + 172800000),
        temperature: { min: 20, max: 28 },
        description: 'Moderate rain',
        icon: '🌧️',
        rain_probability: 70
      },
      {
        date: new Date(Date.now() + 259200000),
        temperature: { min: 18, max: 27 },
        description: 'Mainly clear',
        icon: '🌤️',
        rain_probability: 10
      }
    ],
    alerts: []
  };
}

// ==================== CROP PREDICTION RULES ====================
const cropRules = [
  // Bondo rules (10 crops)
  {
    conditions: { subcounty: "bondo", soil: "sandy", season: "long_rains" },
    recommendation: "beans",
    confidence: 85,
    reasons: {
      english: "Beans thrive in sandy soil during long rains with good drainage",
      swahili: "Maharagwe hukua vizuri kwenye udongo wa mchanga wakati wa mvua nyingi",
      luo: "Bo ma okony gi tongo anyong e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "clay", season: "short_rains" },
    recommendation: "maize",
    confidence: 80,
    reasons: {
      english: "Maize grows well in clay soil during short rains",
      swahili: "Mahindi hukua vizuri kwenye udongo wa mfinyanzi wakati wa mvua fupi",
      luo: "Oduma donjo maber e tongo lal e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "loam", season: "long_rains" },
    recommendation: "sorghum",
    confidence: 90,
    reasons: {
      english: "Sorghum is drought-resistant and grows well in loam soil",
      swahili: "Mtama unaomvumilia ukame na hukua vizuri kwenye udongo wa tanuri",
      luo: "Bel donjo maber e tongo ber e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "sandy", season: "dry" },
    recommendation: "cassava",
    confidence: 75,
    reasons: {
      english: "Cassava is drought-tolerant and grows well in sandy soil",
      swahili: "Muhogo unavumilia ukame na hukua vizuri kwenye udongo wa mchanga",
      luo: "Mogo nyalo turo e kwo e tongo anyong"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "clay", season: "long_rains" },
    recommendation: "rice",
    confidence: 88,
    reasons: {
      english: "Rice requires clay soil that retains water during long rains",
      swahili: "Mchele unahitaji udongo wa mfinyanzi unaoshika maji wakati wa mvua nyingi",
      luo: "Mchele donjo maber e tongo lal e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "loam", season: "short_rains" },
    recommendation: "soybeans",
    confidence: 82,
    reasons: {
      english: "Soybeans thrive in loam soil during short rains",
      swahili: "Soya hukua vizuri kwenye udongo wa tanuri wakati wa mvua fupi",
      luo: "Soy donjo maber e tongo ber e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "sandy", season: "short_rains" },
    recommendation: "green_grams",
    confidence: 78,
    reasons: {
      english: "Green grams are suitable for sandy soil in short rains",
      swahili: "Pojo ni sawa kwa udongo wa mchanga wakati wa mvua fupi",
      luo: "Ngege ber mondo tiyo gi tongo anyong e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "clay", season: "dry" },
    recommendation: "millet",
    confidence: 70,
    reasons: {
      english: "Millet is drought-tolerant and grows in clay soil",
      swahili: "Uwele unavumilia ukame na hukua kwenye udongo wa mfinyanzi",
      luo: "Belo ma nyalo turo e kwo e tongo lal"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "loam", season: "dry" },
    recommendation: "sweet_potatoes",
    confidence: 85,
    reasons: {
      english: "Sweet potatoes grow well in loam soil during dry season",
      swahili: "Viazi vitamu hukua vizuri kwenye udongo wa tanuri wakati wa kiangazi",
      luo: "Rabuon donjo maber e tongo ber e piny kwo"
    }
  },
  {
    conditions: { subcounty: "bondo", soil: "sandy", season: "long_rains" },
    recommendation: "watermelons",
    confidence: 80,
    reasons: {
      english: "Watermelons thrive in sandy soil with good drainage during long rains",
      swahili: "Mtikiti hukua vizuri kwenye udongo wa mchanga wenye mitiririko mzuri wakati wa mvua nyingi",
      luo: "Mikwere donjo maber e tongo anyong e piny ruodho"
    }
  },

  // Ugunja rules (10 crops)
  {
    conditions: { subcounty: "ugunja", soil: "sandy", season: "long_rains" },
    recommendation: "cowpeas",
    confidence: 85,
    reasons: {
      english: "Cowpeas are ideal for sandy soils in Ugunja during long rains",
      swahili: "Kunde ni bora kwa udongo wa mchanga huko Ugunja wakati wa mvua nyingi",
      luo: "Bo ma nyoyo donjo maber e Ugunja gi tongo anyong"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "clay", season: "short_rains" },
    recommendation: "pigeon_peas",
    confidence: 82,
    reasons: {
      english: "Pigeon peas grow well in clay soil during short rains",
      swahili: "Mbaazi hukua vizuri kwenye udongo wa mfinyanzi wakati wa mvua fupi",
      luo: "Otho donjo maber e tongo lal e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "loam", season: "long_rains" },
    recommendation: "sunflower",
    confidence: 78,
    reasons: {
      english: "Sunflowers thrive in loam soil during long rains",
      swahili: "Alizeti hukua vizuri kwenye udongo wa tanuri wakati wa mvua nyingi",
      luo: "Abir donjo maber e tongo ber e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "sandy", season: "dry" },
    recommendation: "groundnuts",
    confidence: 75,
    reasons: {
      english: "Groundnuts are drought-resistant and suitable for sandy soil",
      swahili: "Njugu unavumilia ukame na unafaa kwa udongo wa mchanga",
      luo: "Nguo ma nyalo turo e kwo e tongo anyong"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "clay", season: "long_rains" },
    recommendation: "cotton",
    confidence: 72,
    reasons: {
      english: "Cotton requires clay soil that retains moisture during long rains",
      swahili: "Pamba unahitaji udongo wa mfinyanzi unaoshika unyevu wakati wa mvua nyingi",
      luo: "Pamba donjo maber e tongo lal e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "loam", season: "short_rains" },
    recommendation: "tomatoes",
    confidence: 88,
    reasons: {
      english: "Tomatoes thrive in loam soil during short rains",
      swahili: "Nyanya hukua vizuri kwenye udongo wa tanuri wakati wa mvua fupi",
      luo: "Nyanya donjo maber e tongo ber e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "sandy", season: "short_rains" },
    recommendation: "onions",
    confidence: 80,
    reasons: {
      english: "Onions grow well in sandy soil during short rains",
      swahili: "Vitunguu hukua vizuri kwenye udongo wa mchanga wakati wa mvua fupi",
      luo: "Kitunguu donjo maber e tongo anyong e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "clay", season: "dry" },
    recommendation: "sugarcane",
    confidence: 85,
    reasons: {
      english: "Sugarcane is drought-tolerant and grows in clay soil",
      swahili: "Mia unavumilia ukame na hukua kwenye udongo wa mfinyanzi",
      luo: "Mia nyalo turo e kwo e tongo lal"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "loam", season: "dry" },
    recommendation: "potatoes",
    confidence: 82,
    reasons: {
      english: "Potatoes grow well in loam soil during dry season",
      swahili: "Viazi hukua vizuri kwenye udongo wa tanuri wakati wa kiangazi",
      luo: "Rabuon donjo maber e tongo ber e piny kwo"
    }
  },
  {
    conditions: { subcounty: "ugunja", soil: "sandy", season: "long_rains" },
    recommendation: "carrots",
    confidence: 78,
    reasons: {
      english: "Carrots thrive in sandy soil with good drainage during long rains",
      swahili: "Karoti hukua vizuri kwenye udongo wa mchanga wenye mitiririko mzuri wakati wa mvua nyingi",
      luo: "Karot donjo maber e tongo anyong e piny ruodho"
    }
  },

  // Yala rules (10 crops)
  {
    conditions: { subcounty: "yala", soil: "loam", season: "long_rains" },
    recommendation: "rice",
    confidence: 95,
    reasons: {
      english: "Yala's loam soil is perfect for rice cultivation during long rains",
      swahili: "Udongo wa tanuri wa Yala unafaa kwa kilimo cha mchele wakati wa mvua nyingi",
      luo: "Mchele donjo maber e Yala gi tongo ber e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "clay", season: "short_rains" },
    recommendation: "sweet_potatoes",
    confidence: 88,
    reasons: {
      english: "Sweet potatoes grow well in clay soil during short rains",
      swahili: "Viazi vitamu hukua vizuri kwenye udongo wa mfinyanzi wakati wa mvua fupi",
      luo: "Rabuon donjo maber e tongo lal e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "sandy", season: "long_rains" },
    recommendation: "cabbage",
    confidence: 85,
    reasons: {
      english: "Cabbage thrives in sandy soil during long rains",
      swahili: "Kabichi hukua vizuri kwenye udongo wa mchanga wakati wa mvua nyingi",
      luo: "Kabich donjo maber e tongo anyong e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "loam", season: "short_rains" },
    recommendation: "kale",
    confidence: 90,
    reasons: {
      english: "Kale grows exceptionally well in Yala's loam soil during short rains",
      swahili: "Sukumawiki hukua vizuri sana kwenye udongo wa tanuri wa Yala wakati wa mvua fupi",
      luo: "Sukumawiki donjo maber e Yala gi tongo ber e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "clay", season: "long_rains" },
    recommendation: "spinach",
    confidence: 82,
    reasons: {
      english: "Spinach requires clay soil that retains moisture during long rains",
      swahili: "Mchicha unahitaji udongo wa mfinyanzi unaoshika unyevu wakati wa mvua nyingi",
      luo: "Mchicha donjo maber e tongo lal e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "sandy", season: "dry" },
    recommendation: "pumpkins",
    confidence: 75,
    reasons: {
      english: "Pumpkins are drought-tolerant and grow well in sandy soil",
      swahili: "Maboga unavumilia ukame na hukua vizuri kwenye udongo wa mchanga",
      luo: "Boga ma nyalo turo e kwo e tongo anyong"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "loam", season: "dry" },
    recommendation: "eggplant",
    confidence: 78,
    reasons: {
      english: "Eggplant grows well in loam soil during dry season",
      swahili: "Biringanya hukua vizuri kwenye udongo wa tanuri wakati wa kiangazi",
      luo: "Biringanya donjo maber e tongo ber e piny kwo"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "clay", season: "short_rains" },
    recommendation: "okra",
    confidence: 80,
    reasons: {
      english: "Okra thrives in clay soil during short rains",
      swahili: "Bamia hukua vizuri kwenye udongo wa mfinyanzi wakati wa mvua fupi",
      luo: "Bamia donjo maber e tongo lal e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "sandy", season: "short_rains" },
    recommendation: "cucumber",
    confidence: 82,
    reasons: {
      english: "Cucumbers grow well in sandy soil during short rains",
      swahili: "Tangawizi hukua vizuri kwenye udongo wa mchanga wakati wa mvua fupi",
      luo: "Tangawisi donjo maber e tongo anyong e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "yala", soil: "loam", season: "long_rains" },
    recommendation: "bananas",
    confidence: 92,
    reasons: {
      english: "Bananas thrive in Yala's fertile loam soil during long rains",
      swahili: "Ndizi hukua vizuri kwenye udongo wa tanuri wa Yala wakati wa mvua nyingi",
      luo: "Rabuon donjo maber e Yala gi tongo ber e piny ruodho"
    }
  },

  // Gem rules (10 crops)
  {
    conditions: { subcounty: "gem", soil: "loam", season: "long_rains" },
    recommendation: "soybeans",
    confidence: 82,
    reasons: {
      english: "Soybeans thrive in Gem's loam soil during long rains",
      swahili: "Soya hukua vizuri kwenye udongo wa tanuri wa Gem wakati wa mvua nyingi",
      luo: "Soy donjo maber e Gem gi tongo ber"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "sandy", season: "short_rains" },
    recommendation: "green_grams",
    confidence: 78,
    reasons: {
      english: "Green grams are suitable for Gem's sandy soil in short rains",
      swahili: "Pojo ni sawa kwa udongo wa mchanga wa Gem wakati wa mvua fupi",
      luo: "Ngege ber mondo tiyo gi tongo anyong e Gem"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "clay", season: "long_rains" },
    recommendation: "tea",
    confidence: 85,
    reasons: {
      english: "Tea requires clay soil with good moisture retention in Gem during long rains",
      swahili: "Chai unahitaji udongo wa mfinyanzi unaoshika unyevu vizuri Gem wakati wa mvua nyingi",
      luo: "Chai donjo maber e Gem gi tongo lal e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "loam", season: "short_rains" },
    recommendation: "coffee",
    confidence: 88,
    reasons: {
      english: "Coffee grows well in Gem's loam soil during short rains",
      swahili: "Kahawa hukua vizuri kwenye udongo wa tanuri wa Gem wakati wa mvua fupi",
      luo: "Kahawa donjo maber e Gem gi tongo ber e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "sandy", season: "dry" },
    recommendation: "sisal",
    confidence: 70,
    reasons: {
      english: "Sisal is drought-resistant and suitable for sandy soil in Gem",
      swahili: "Mkonge unavumilia ukame na unafaa kwa udongo wa mchanga Gem",
      luo: "Mkonge ma nyalo turo e kwo e Gem gi tongo anyong"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "clay", season: "short_rains" },
    recommendation: "pyrethrum",
    confidence: 75,
    reasons: {
      english: "Pyrethrum grows well in clay soil during short rains in Gem",
      swahili: "Pyrethrum hukua vizuri kwenye udongo wa mfinyanzi wakati wa mvua fupi Gem",
      luo: "Pyrethrum donjo maber e Gem gi tongo lal e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "loam", season: "dry" },
    recommendation: "avocado",
    confidence: 90,
    reasons: {
      english: "Avocado trees thrive in Gem's loam soil during dry season",
      swahili: "Mikunde hukua vizuri kwenye udongo wa tanuri wa Gem wakati wa kiangazi",
      luo: "Mikunde donjo maber e Gem gi tongo ber e piny kwo"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "sandy", season: "long_rains" },
    recommendation: "mangoes",
    confidence: 85,
    reasons: {
      english: "Mangoes grow well in sandy soil with good drainage in Gem during long rains",
      swahili: "Maembe hukua vizuri kwenye udongo wa mchanga wenye mitiririko mzuri Gem wakati wa mvua nyingi",
      luo: "Maembe donjo maber e Gem gi tongo anyong e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "clay", season: "dry" },
    recommendation: "macadamia",
    confidence: 80,
    reasons: {
      english: "Macadamia nuts are drought-tolerant and grow in clay soil in Gem",
      swahili: "Macadamia unavumilia ukame na hukua kwenye udongo wa mfinyanzi Gem",
      luo: "Macadamia nyalo turo e kwo e Gem gi tongo lal"
    }
  },
  {
    conditions: { subcounty: "gem", soil: "loam", season: "long_rains" },
    recommendation: "passion_fruit",
    confidence: 88,
    reasons: {
      english: "Passion fruit thrives in Gem's loam soil during long rains",
      swahili: "Passion hukua vizuri kwenye udongo wa tanuri wa Gem wakati wa mvua nyingi",
      luo: "Passion donjo maber e Gem gi tongo ber e piny ruodho"
    }
  },

  // Alego rules (10 crops)
  {
    conditions: { subcounty: "alego", soil: "sandy", season: "short_rains" },
    recommendation: "green_grams",
    confidence: 78,
    reasons: {
      english: "Green grams are suitable for Alego's sandy soil in short rains",
      swahili: "Pojo ni sawa kwa udongo wa mchanga wa Alego wakati wa mvua fupi",
      luo: "Ngege ber mondo tiyo gi tongo anyong e Alego"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "clay", season: "long_rains" },
    recommendation: "rice",
    confidence: 85,
    reasons: {
      english: "Rice grows well in Alego's clay soil during long rains",
      swahili: "Mchele hukua vizuri kwenye udongo wa mfinyanzi wa Alego wakati wa mvua nyingi",
      luo: "Mchele donjo maber e Alego gi tongo lal e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "loam", season: "short_rains" },
    recommendation: "beans",
    confidence: 90,
    reasons: {
      english: "Beans thrive in Alego's loam soil during short rains",
      swahili: "Maharagwe hukua vizuri kwenye udongo wa tanuri wa Alego wakati wa mvua fupi",
      luo: "Bo donjo maber e Alego gi tongo ber e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "sandy", season: "dry" },
    recommendation: "cowpeas",
    confidence: 75,
    reasons: {
      english: "Cowpeas are drought-resistant and suitable for Alego's sandy soil",
      swahili: "Kunde unavumilia ukame na unafaa kwa udongo wa mchanga wa Alego",
      luo: "Bo ma nyoyo nyalo turo e kwo e Alego gi tongo anyong"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "clay", season: "short_rains" },
    recommendation: "sorghum",
    confidence: 82,
    reasons: {
      english: "Sorghum grows well in clay soil during short rains in Alego",
      swahili: "Mtama hukua vizuri kwenye udongo wa mfinyanzi wakati wa mvua fupi Alego",
      luo: "Bel donjo maber e Alego gi tongo lal e piny ruodho machon"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "loam", season: "long_rains" },
    recommendation: "maize",
    confidence: 88,
    reasons: {
      english: "Maize thrives in Alego's loam soil during long rains",
      swahili: "Mahindi hukua vizuri kwenye udongo wa tanuri wa Alego wakati wa mvua nyingi",
      luo: "Oduma donjo maber e Alego gi tongo ber e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "sandy", season: "long_rains" },
    recommendation: "watermelons",
    confidence: 80,
    reasons: {
      english: "Watermelons grow well in Alego's sandy soil during long rains",
      swahili: "Mtikiti hukua vizuri kwenye udongo wa mchanga wa Alego wakati wa mvua nyingi",
      luo: "Mikwere donjo maber e Alego gi tongo anyong e piny ruodho"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "clay", season: "dry" },
    recommendation: "millet",
    confidence: 70,
    reasons: {
      english: "Millet is drought-tolerant and grows in Alego's clay soil",
      swahili: "Uwele unavumilia ukame na hukua kwenye udongo wa mfinyanzi wa Alego",
      luo: "Belo ma nyalo turo e kwo e Alego gi tongo lal"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "loam", season: "dry" },
    recommendation: "sweet_potatoes",
    confidence: 85,
    reasons: {
      english: "Sweet potatoes grow well in Alego's loam soil during dry season",
      swahili: "Viazi vitamu hukua vizuri kwenye udongo wa tanuri wa Alego wakati wa kiangazi",
      luo: "Rabuon donjo maber e Alego gi tongo ber e piny kwo"
    }
  },
  {
    conditions: { subcounty: "alego", soil: "sandy", season: "short_rains" },
    recommendation: "groundnuts",
    confidence: 78,
    reasons: {
      english: "Groundnuts are suitable for Alego's sandy soil in short rains",
      swahili: "Njugu ni sawa kwa udongo wa mchanga wa Alego wakati wa mvua fupi",
      luo: "Nguo ber mondo tiyo gi tongo anyong e Alego e piny ruodho machon"
    }
  }
];
// ==================== ROUTES ====================

// Serve the main web app
app.get('/', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
        <title>Fahamu Shamba - Smart Farming</title>
        <style>
            body { font-family: Arial, sans-serif; margin: 0; padding: 20px; background: #f5f5f5; }
            .container { max-width: 800px; margin: 0 auto; background: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
            .form-group { margin-bottom: 20px; }
            label { display: block; margin-bottom: 8px; font-weight: bold; color: #333; }
            select, input { width: 100%; padding: 12px; border: 1px solid #ddd; border-radius: 5px; font-size: 16px; }
            button { background: #4CAF50; color: white; padding: 15px 30px; border: none; border-radius: 5px; cursor: pointer; font-size: 16px; width: 100%; }
            button:hover { background: #45a049; }
            .result { margin-top: 30px; padding: 20px; background: #f8f9fa; border-radius: 5px; }
            .crop-name { color: #2c5f2d; font-size: 24px; font-weight: bold; }
            .confidence { color: #666; }
        </style>
    </head>
    <body>
        <div class="container">
            <h1>🌱 Fahamu Shamba</h1>
            <p>Get smart crop recommendations for Siaya County</p>
            
            <div id="prediction-form">
                <div class="form-group">
                    <label for="subCounty">Sub-County:</label>
                    <select id="subCounty">
                        <option value="">Select Sub-County</option>
                        <option value="bondo">Bondo</option>
                        <option value="ugunja">Ugunja</option>
                        <option value="yala">Yala</option>
                        <option value="gem">Gem</option>
                        <option value="alego">Alego</option>
                    </select>
                </div>
                
                <div class="form-group">
                    <label for="soilType">Soil Type:</label>
                    <select id="soilType">
                        <option value="">Select Soil Type</option>
                        <option value="sandy">Sandy</option>
                        <option value="clay">Clay</option>
                        <option value="loam">Loam</option>
                    </select>
                </div>
                
                <div class="form-group">
                    <label for="season">Season:</label>
                    <select id="season">
                        <option value="">Select Season</option>
                        <option value="long_rains">Long Rains</option>
                        <option value="short_rains">Short Rains</option>
                        <option value="dry">Dry Season</option>
                    </select>
                </div>
                
                <button onclick="getPrediction()">Get Crop Recommendation</button>
            </div>
            
            <div id="result" class="result" style="display: none;"></div>
        </div>

        <script>
            async function getPrediction() {
                const subCounty = document.getElementById('subCounty').value;
                const soilType = document.getElementById('soilType').value;
                const season = document.getElementById('season').value;
                
                if (!subCounty || !soilType || !season) {
                    alert('Please fill in all fields');
                    return;
                }
                
                try {
                    const response = await fetch('/api/predict', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ subCounty, soilType, season })
                    });
                    
                    const data = await response.json();
                    const resultDiv = document.getElementById('result');
                    
                    if (data.success) {
                        resultDiv.innerHTML = \`
                            <h2>Recommended Crop</h2>
                            <div class="crop-name">\${data.crop}</div>
                            <div class="confidence">Confidence: \${data.confidence}%</div>
                            <p><strong>Reason:</strong> \${data.reason}</p>
                        \`;
                        resultDiv.style.display = 'block';
                    } else {
                        resultDiv.innerHTML = \`<p style="color: red;">Error: \${data.message}</p>\`;
                        resultDiv.style.display = 'block';
                    }
                } catch (error) {
                    const resultDiv = document.getElementById('result');
                    resultDiv.innerHTML = \`<p style="color: red;">Network error: \${error.message}</p>\`;
                    resultDiv.style.display = 'block';
                }
            }
        </script>
    </body>
    </html>
  `);
});

// Serve the farmer dashboard
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'farmer-dashboard.html'));
});

app.get('/farmer-dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'farmer-dashboard.html'));
});

// Serve the dashboard (legacy)
app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// Serve the API tester
app.get('/api-tester', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'api-tester.html'));
});

// Serve the USSD simulator
app.get('/ussd-simulator', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ussd-simulator.html'));
});

// Enhanced Prediction API with proper error handling
app.post('/api/predict', validatePredictionInput, (req, res) => {
  const { subCounty, soilType, season, language = 'english', phoneNumber } = req.body;

  const normalizedLanguage = normalizeLanguage(language);
  const normalizedPhone = normalizePhoneNumber(phoneNumber);

  console.log('Received prediction request:', { subCounty, soilType, season, language: normalizedLanguage, phoneNumber: normalizedPhone });

  const matchedRule = cropRules.find(rule => 
    rule.conditions.subcounty === subCounty.toLowerCase() &&
    rule.conditions.soil === soilType.toLowerCase() &&
    rule.conditions.season === season.toLowerCase()
  );

  if (!matchedRule) {
    return res.status(404).json({
      success: false,
      message: "No matching crop recommendation found for your inputs"
    });
  }

  const localizedReason = matchedRule.reasons[normalizedLanguage] || matchedRule.reasons.english;

  if (normalizedPhone) {
    db.run(
      `INSERT INTO farmers (phone_number, sub_county, soil_type, preferred_language)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(phone_number) DO UPDATE SET 
         sub_county = excluded.sub_county,
         soil_type = excluded.soil_type,
         preferred_language = excluded.preferred_language`,
      [normalizedPhone, subCounty, soilType, normalizedLanguage],
      (err) => {
        if (err) {
          console.error('Error upserting farmer record:', err);
        }
      }
    );
  }

  db.run(
    `INSERT INTO predictions (sub_county, soil_type, season, predicted_crop, confidence, reason, phone_number)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [subCounty, soilType, season, matchedRule.recommendation, matchedRule.confidence, localizedReason, normalizedPhone],
    async function(err) {
      if (err) {
        console.error('Error saving prediction:', err);
        return res.status(500).json({
          success: false,
          message: 'Failed to save prediction to database'
        });
      }

      const alternatives = cropRules
        .filter(rule => rule.conditions.subcounty === subCounty.toLowerCase())
        .filter(rule => rule.recommendation !== matchedRule.recommendation)
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, 3)
        .map(rule => ({
          crop: rule.recommendation,
          confidence: rule.confidence,
          soil: rule.conditions.soil,
          season: rule.conditions.season,
          reason: rule.reasons[normalizedLanguage] || rule.reasons.english
        }));

      let notificationStatus = {
        queued: false,
        channel: 'safaricom_sms',
        reason: 'Phone number not provided'
      };

      if (normalizedPhone) {
        notificationStatus = await sendRecommendationNotification(normalizedPhone, {
          crop: matchedRule.recommendation,
          confidence: matchedRule.confidence,
          reason: localizedReason,
          subCounty,
          season,
          soilType
        });
      }

      res.json({
        success: true,
        crop: matchedRule.recommendation,
        confidence: matchedRule.confidence,
        reason: localizedReason,
        message: "Prediction successful",
        predictionId: this.lastID,
        submitted_at: new Date().toISOString(),
        alternatives,
        notificationStatus
      });
    }
  );
});

// USSD endpoint
app.post('/api/ussd', (req, res) => {
  try {
    const { sessionId, serviceCode, phoneNumber, text } = req.body;
    
    // Validate input
    if (text === null || text === undefined) {
      const response = `CON Karibu Fahamu Shamba. Choose language:\n1. English\n2. Kiswahili\n3. Dholuo`;
      res.set('Content-Type', 'text/plain');
      return res.send(response);
    }
    
    let response = "";
    const textArray = text.split('*').filter(x => x.length > 0);
    
    // Fix Issue 1: Handle empty text properly
    if (text === '' || textArray.length === 0) {
      // First screen - language selection
      response = `CON Karibu Fahamu Shamba. Choose language:\n1. English\n2. Kiswahili\n3. Dholuo`;
    } else if (textArray.length === 1) {
      // Second screen - main menu after language
      const language = getLanguage(textArray[0]);
      response = `CON ${getTranslation('select_option', language)}\n1. ${getTranslation('get_advice', language)}\n2. ${getTranslation('about', language)}`;
    } else if (textArray.length === 2) {
      // Fix Issue 2: Handle menu selection properly
      const language = getLanguage(textArray[0]);
      const menuChoice = textArray[1];
      
      if (menuChoice === '1') {
        // Crop advice flow
        response = `CON ${getTranslation('select_subcounty', language)}\n1. Bondo\n2. Ugunja\n3. Yala\n4. Gem\n5. Alego`;
      } else if (menuChoice === '2') {
        // About section
        response = `END Fahamu Shamba - Smart Farming Assistant\nGet crop recommendations based on your location, soil type and season.`;
      } else {
        response = `CON ${getTranslation('select_option', language)}\n1. ${getTranslation('get_advice', language)}\n2. ${getTranslation('about', language)}`;
      }
    } else if (textArray.length === 3) {
      // Soil selection screen
      const language = getLanguage(textArray[0]);
      response = `CON ${getTranslation('select_soil', language)}\n1. ${getTranslation('sandy', language)}\n2. ${getTranslation('clay', language)}\n3. ${getTranslation('loam', language)}`;
    } else if (textArray.length === 4) {
      // Season selection screen
      const language = getLanguage(textArray[0]);
      response = `CON ${getTranslation('select_season', language)}\n1. ${getTranslation('long_rains', language)}\n2. ${getTranslation('short_rains', language)}\n3. ${getTranslation('dry', language)}`;
    } else if (textArray.length === 5) {
      // Fix Issue 3: Use recommendation engine instead of hardcoded logic
      const language = getLanguage(textArray[0]);
      const subcounties = ['bondo', 'ugunja', 'yala', 'gem', 'alego'];
      const soils = ['sandy', 'clay', 'loam'];
      const seasons = ['long_rains', 'short_rains', 'dry'];
      
      const subCountyIndex = parseInt(textArray[2]) - 1;
      const soilIndex = parseInt(textArray[3]) - 1;
      const seasonIndex = parseInt(textArray[4]) - 1;
      
      // Validate selections
      if (subCountyIndex < 0 || subCountyIndex >= subcounties.length ||
          soilIndex < 0 || soilIndex >= soils.length ||
          seasonIndex < 0 || seasonIndex >= seasons.length) {
        response = `END ${getTranslation('invalid_selection', language)}. ${getTranslation('try_again', language)}`;
      } else {
        const subCounty = subcounties[subCountyIndex];
        const soilType = soils[soilIndex];
        const season = seasons[seasonIndex];
        
        // Use recommendation engine
        const recommendationResult = recommendationEngine.getRecommendations({
          subCounty,
          soilType,
          season,
          budget: 5000,
          farmSize: 1,
          waterSource: 'Rainfall'
        });
        
        if (recommendationResult.recommendations && recommendationResult.recommendations.length > 0) {
          const topCrop = recommendationResult.recommendations[0];
          const reasons = topCrop.reasons || {};
          const reason = reasons[language] || reasons.english || 'Good fit for your conditions';
          
          // Save to database for USSD users
          try {
            const stmt = db.prepare(
              `INSERT INTO predictions (phone_number, sub_county, soil_type, season, predicted_crop, confidence, reason) 
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            );
            stmt.run(phoneNumber, subCounty, soilType, season, topCrop.name, topCrop.score, reason);
            stmt.finalize();
          } catch (dbError) {
            console.error('Database error:', dbError);
          }
          
          response = `END ${getTranslation('recommendation', language)}: ${topCrop.name}\nScore: ${topCrop.score}%\n${reason}`;
        } else {
          response = `END ${getTranslation('no_recommendation', language)}`;
        }
      }
    } else {
      response = `END Invalid input. Please try again.`;
    }
    
    res.set('Content-Type', 'text/plain');
    res.send(response);
  } catch (error) {
    console.error('USSD Error:', error);
    const response = `END An error occurred. Please try again later.`;
    res.set('Content-Type', 'text/plain');
    res.send(response);
  }
});

// Save user feedback about recommendations
app.post('/api/feedback', async (req, res) => {
  const { predictionId, phoneNumber, helpful, comments = '' } = req.body;

  if (!predictionId || typeof helpful !== 'boolean') {
    return res.status(400).json({
      success: false,
      message: 'predictionId and helpful flag are required'
    });
  }

  const trimmedComments = comments ? comments.toString().trim().slice(0, 500) : null;
  const normalizedPhone = normalizePhoneNumber(phoneNumber);

  try {
    await dbAsync.run(
      `INSERT INTO feedback (prediction_id, phone_number, is_helpful, comments)
       VALUES (?, ?, ?, ?)`,
      [predictionId, normalizedPhone, helpful ? 1 : 0, trimmedComments]
    );

    res.json({
      success: true,
      message: 'Feedback recorded. Thank you!'
    });
  } catch (error) {
    console.error('Error saving feedback:', error);
    res.status(500).json({
      success: false,
      message: 'Unable to save feedback'
    });
  }
});

// Get prediction history
app.get('/api/predictions', (req, res) => {
  const { phoneNumber, limit = 10 } = req.query;
  
  let query = `SELECT * FROM predictions`;
  let params = [];
  
  if (phoneNumber) {
    query += ` WHERE phone_number = ?`;
    params.push(phoneNumber);
  }
  
  query += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(parseInt(limit));

  db.all(query, params, (err, rows) => {
    if (err) {
      console.error('Error fetching predictions:', err);
      return res.status(500).json({ 
        success: false,
        error: 'Failed to fetch predictions' 
      });
    }
    res.json({ 
      success: true,
      predictions: rows 
    });
  });
});

// Get farmers endpoint
app.get('/api/farmers', (req, res) => {
  const { limit = 50 } = req.query;
  
  db.all(`SELECT * FROM farmers ORDER BY created_at DESC LIMIT ?`, [parseInt(limit)], (err, rows) => {
    if (err) {
      console.error('Error fetching farmers:', err);
      return res.status(500).json({ 
        success: false,
        error: 'Failed to fetch farmers' 
      });
    }
    res.json({ 
      success: true,
      farmers: rows 
    });
  });
});

// Get market data
app.get('/api/market', (req, res) => {
  const marketData = [
    { crop: 'Beans', bondo: 85, ugunja: 82, yala: 88, trend: 'up' },
    { crop: 'Maize', bondo: 65, ugunja: 68, yala: 62, trend: 'down' },
    { crop: 'Rice', bondo: 120, ugunja: 118, yala: 125, trend: 'up' },
    { crop: 'Sorghum', bondo: 95, ugunja: 92, yala: 98, trend: 'up' },
    { crop: 'Millet', bondo: 110, ugunja: 105, yala: 112, trend: 'down' }
  ];
  res.json({ 
    success: true,
    updatedAt: new Date().toISOString(),
    marketData 
  });
});

// Get market trends by market center
app.get('/api/market-trends', (req, res) => {
  const marketCenters = {
    'siaya-town': {
      name: 'Siaya Town',
      location: 'Siaya',
      lastUpdated: new Date().toISOString(),
      crops: [
        { crop: 'Maize', price: 62, trend: 'down', changePercent: -2.4, history: [65, 64, 63, 62] },
        { crop: 'Beans', price: 88, trend: 'up', changePercent: 3.5, history: [85, 86, 87, 88] },
        { crop: 'Rice', price: 125, trend: 'up', changePercent: 2.0, history: [122, 123, 124, 125] },
        { crop: 'Sorghum', price: 98, trend: 'stable', changePercent: 0.0, history: [98, 98, 98, 98] },
        { crop: 'Groundnuts', price: 112, trend: 'down', changePercent: -1.8, history: [114, 113, 112, 112] }
      ]
    },
    'bondo': {
      name: 'Bondo Market',
      location: 'Bondo',
      lastUpdated: new Date().toISOString(),
      crops: [
        { crop: 'Maize', price: 65, trend: 'stable', changePercent: 0.0, history: [65, 65, 65, 65] },
        { crop: 'Beans', price: 85, trend: 'up', changePercent: 2.4, history: [83, 84, 84, 85] },
        { crop: 'Rice', price: 120, trend: 'up', changePercent: 1.7, history: [118, 119, 119, 120] },
        { crop: 'Sorghum', price: 95, trend: 'up', changePercent: 1.1, history: [94, 94, 95, 95] },
        { crop: 'Tomatoes', price: 75, trend: 'down', changePercent: -3.2, history: [78, 77, 76, 75] }
      ]
    },
    'yala': {
      name: 'Yala Market',
      location: 'Yala',
      lastUpdated: new Date().toISOString(),
      crops: [
        { crop: 'Maize', price: 62, trend: 'down', changePercent: -1.6, history: [63, 63, 62, 62] },
        { crop: 'Beans', price: 88, trend: 'up', changePercent: 2.3, history: [86, 87, 87, 88] },
        { crop: 'Rice', price: 125, trend: 'up', changePercent: 2.0, history: [122, 123, 124, 125] },
        { crop: 'Cassava', price: 37, trend: 'down', changePercent: -2.6, history: [38, 38, 37, 37] },
        { crop: 'Sweet Potatoes', price: 42, trend: 'up', changePercent: 1.2, history: [41, 41, 42, 42] }
      ]
    },
    'ugunja': {
      name: 'Ugunja Market',
      location: 'Ugunja',
      lastUpdated: new Date().toISOString(),
      crops: [
        { crop: 'Maize', price: 68, trend: 'up', changePercent: 1.5, history: [67, 67, 68, 68] },
        { crop: 'Beans', price: 82, trend: 'down', changePercent: -1.2, history: [83, 83, 82, 82] },
        { crop: 'Rice', price: 118, trend: 'stable', changePercent: 0.0, history: [118, 118, 118, 118] },
        { crop: 'Sorghum', price: 92, trend: 'down', changePercent: -2.1, history: [94, 93, 92, 92] },
        { crop: 'Groundnuts', price: 108, trend: 'up', changePercent: 1.9, history: [106, 107, 107, 108] }
      ]
    },
    'gem': {
      name: 'Gem Market',
      location: 'Gem',
      lastUpdated: new Date().toISOString(),
      crops: [
        { crop: 'Maize', price: 66, trend: 'up', changePercent: 2.0, history: [64, 65, 65, 66] },
        { crop: 'Beans', price: 84, trend: 'up', changePercent: 2.4, history: [82, 83, 83, 84] },
        { crop: 'Rice', price: 119, trend: 'up', changePercent: 0.8, history: [118, 118, 119, 119] },
        { crop: 'Sweet Potatoes', price: 39, trend: 'up', changePercent: 2.6, history: [38, 38, 39, 39] },
        { crop: 'Kales', price: 49, trend: 'down', changePercent: -1.0, history: [50, 50, 49, 49] }
      ]
    },
    'alego': {
      name: 'Alego Market',
      location: 'Alego',
      lastUpdated: new Date().toISOString(),
      crops: [
        { crop: 'Maize', price: 63, trend: 'down', changePercent: -1.6, history: [64, 64, 63, 63] },
        { crop: 'Beans', price: 86, trend: 'up', changePercent: 1.2, history: [85, 85, 86, 86] },
        { crop: 'Rice', price: 122, trend: 'up', changePercent: 1.7, history: [120, 121, 121, 122] },
        { crop: 'Sorghum', price: 97, trend: 'up', changePercent: 2.1, history: [95, 96, 96, 97] },
        { crop: 'Cassava', price: 38, trend: 'up', changePercent: 2.7, history: [37, 37, 38, 38] }
      ]
    }
  };

  res.json({
    success: true,
    data: marketCenters,
    timestamp: new Date().toISOString()
  });
});

// Get market prediction for a specific crop
app.get('/api/market-prediction/:crop', (req, res) => {
  const crop = req.params.crop.toLowerCase();
  const predictions = {
    'maize': {
      crop: 'Maize',
      currentAvgPrice: 64.33,
      prediction: 'DOWN',
      confidence: 65,
      forecastPrice: 61,
      reason: 'Post-harvest season leading to increased supply',
      timeline: '2-3 weeks'
    },
    'beans': {
      crop: 'Beans',
      currentAvgPrice: 85.33,
      prediction: 'UP',
      confidence: 72,
      forecastPrice: 89,
      reason: 'Growing demand and seasonal scarcity',
      timeline: '1-2 weeks'
    },
    'rice': {
      crop: 'Rice',
      currentAvgPrice: 120.67,
      prediction: 'UP',
      confidence: 68,
      forecastPrice: 126,
      reason: 'Limited supply and increasing demand',
      timeline: '2-3 weeks'
    },
    'sorghum': {
      crop: 'Sorghum',
      currentAvgPrice: 95.33,
      prediction: 'STABLE',
      confidence: 58,
      forecastPrice: 95,
      reason: 'Steady demand with consistent supply',
      timeline: 'Ongoing'
    },
    'groundnuts': {
      crop: 'Groundnuts',
      currentAvgPrice: 109.33,
      prediction: 'DOWN',
      confidence: 62,
      forecastPrice: 107,
      reason: 'Increased production in current season',
      timeline: '1-2 weeks'
    }
  };

  const prediction = predictions[crop];
  if (prediction) {
    res.json({
      success: true,
      data: prediction,
      timestamp: new Date().toISOString()
    });
  } else {
    res.status(404).json({
      success: false,
      error: 'Crop prediction not found'
    });
  }
});

// High-level system stats for dashboards
app.get('/api/stats', async (req, res) => {
  try {
    const [
      predictionTotals,
      farmerTotals,
      feedbackTotals,
      topCrop,
      topSubCounty,
      lastPrediction
    ] = await Promise.all([
      dbAsync.get(`SELECT COUNT(*) as totalPredictions FROM predictions`),
      dbAsync.get(`SELECT COUNT(*) as totalFarmers FROM farmers`),
      dbAsync.get(`SELECT COUNT(*) as totalFeedback FROM feedback`),
      dbAsync.get(`SELECT predicted_crop as crop, COUNT(*) as count FROM predictions GROUP BY predicted_crop ORDER BY count DESC LIMIT 1`),
      dbAsync.get(`SELECT sub_county as subCounty, COUNT(*) as count FROM predictions GROUP BY sub_county ORDER BY count DESC LIMIT 1`),
      dbAsync.get(`SELECT created_at FROM predictions ORDER BY created_at DESC LIMIT 1`)
    ]);

    res.json({
      success: true,
      data: {
        totalPredictions: predictionTotals?.totalPredictions || 0,
        totalFarmers: farmerTotals?.totalFarmers || 0,
        totalFeedback: feedbackTotals?.totalFeedback || 0,
        topCrop: topCrop?.crop || null,
        topSubCounty: topSubCounty?.subCounty || null,
        lastPredictionAt: lastPrediction?.created_at || null
      }
    });
  } catch (error) {
    console.error('Stats endpoint error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch stats'
    });
  }
});

// ==================== NEW RECOMMENDATION ENDPOINTS ====================

// Get crop recommendations
app.post('/api/recommend', (req, res) => {
  try {
    const { subCounty, soilType, season, budget = 5000, farmSize = 1, waterSource = 'Rainfall' } = req.body;

    // Validate inputs
    if (!subCounty || !soilType || !season) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: subCounty, soilType, season'
      });
    }

    const result = recommendationEngine.getRecommendations({
      subCounty,
      soilType,
      season,
      budget,
      farmSize,
      waterSource
    });

    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('Recommendation error:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating recommendations',
      error: error.message
    });
  }
});

// Analyze complete farm conditions
app.post('/api/analyze-farm', (req, res) => {
  try {
    const { subCounty, soilType, season, budget = 5000, farmSize = 1, waterSource = 'Rainfall' } = req.body;

    if (!subCounty || !soilType || !season) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: subCounty, soilType, season'
      });
    }

    const analysis = recommendationEngine.analyzeFarm({
      subCounty,
      soilType,
      season,
      budget,
      farmSize,
      waterSource
    });

    res.json({
      success: true,
      data: analysis
    });
  } catch (error) {
    console.error('Farm analysis error:', error);
    res.status(500).json({
      success: false,
      message: 'Error analyzing farm',
      error: error.message
    });
  }
});

// Get soil assessment
app.post('/api/soil-assessment', (req, res) => {
  try {
    const { subCounty, soilType } = req.body;

    if (!subCounty || !soilType) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: subCounty, soilType'
      });
    }

    const assessment = recommendationEngine.getSoilAssessment(subCounty, soilType);

    if (!assessment) {
      return res.status(404).json({
        success: false,
        message: 'Soil data not found for this location and type'
      });
    }

    res.json({
      success: true,
      data: assessment
    });
  } catch (error) {
    console.error('Soil assessment error:', error);
    res.status(500).json({
      success: false,
      message: 'Error assessing soil',
      error: error.message
    });
  }
});

// Get market prices
app.get('/api/market-prices', (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        prices: demoData.marketPrices,
        timestamp: new Date().toISOString(),
        currency: 'KSh',
        unit: 'per kg'
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error fetching market prices',
      error: error.message
    });
  }
});

// Get weather data
app.get('/api/weather-data', (req, res) => {
  try {
    const { subCounty, season } = req.query;

    if (!subCounty) {
      // Return all weather data
      return res.json({
        success: true,
        data: demoData.weatherData,
        timestamp: new Date().toISOString()
      });
    }

    const weatherData = demoData.weatherData[subCounty.toLowerCase()]?.[season?.toLowerCase() || 'long_rains'];

    if (!weatherData) {
      return res.status(404).json({
        success: false,
        message: 'Weather data not found for this location or season'
      });
    }

    res.json({
      success: true,
      data: {
        location: subCounty,
        season: season || 'long_rains',
        ...weatherData,
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error fetching weather data',
      error: error.message
    });
  }
});

// Register farmer
app.post('/api/register-farmer', async (req, res) => {
  try {
    const { phoneNumber, name, subCounty, soilType, farmSize, waterSource, budget } = req.body;

    if (!phoneNumber || !subCounty || !soilType) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: phoneNumber, subCounty, soilType'
      });
    }

    const normalizedPhone = normalizePhoneNumber(phoneNumber);

    await dbAsync.run(
      `INSERT INTO farmers (phone_number, sub_county, soil_type, preferred_language)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(phone_number) DO UPDATE SET 
         sub_county = excluded.sub_county,
         soil_type = excluded.soil_type`,
      [normalizedPhone, subCounty, soilType, 'english']
    );

    res.json({
      success: true,
      message: 'Farmer registered successfully',
      data: {
        phoneNumber: normalizedPhone,
        subCounty,
        soilType,
        farmSize,
        waterSource,
        budget
      }
    });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({
      success: false,
      message: 'Error registering farmer',
      error: error.message
    });
  }
});

// Get demo sample farmers
app.get('/api/sample-farmers', (req, res) => {
  res.json({
    success: true,
    data: demoData.sampleFarmers,
    message: 'Sample farmer data for MVP testing'
  });
});

// ==================== FARM INPUTS RECOMMENDATION ENDPOINTS ====================

// Get farm input recommendations for a specific crop
app.get('/api/farm-inputs/:cropName', (req, res) => {
  try {
    const { cropName } = req.params;
    const { farmSize = 1 } = req.query;

    const recommendations = recommendationEngine.getFarmInputRecommendations(cropName, parseFloat(farmSize));

    if (recommendations.error) {
      return res.status(404).json({
        success: false,
        message: recommendations.error
      });
    }

    res.json({
      success: true,
      data: recommendations
    });
  } catch (error) {
    console.error('Farm inputs error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching farm inputs',
      error: error.message
    });
  }
});

// Get budget-adjusted input recommendations
app.post('/api/farm-inputs/budget-adjusted', (req, res) => {
  try {
    const { cropName, budget, farmSize = 1 } = req.body;

    if (!cropName || budget === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: cropName, budget'
      });
    }

    const recommendations = recommendationEngine.getBudgetAdjustedInputs(cropName, budget, parseFloat(farmSize));

    if (recommendations.error) {
      return res.status(404).json({
        success: false,
        message: recommendations.error
      });
    }

    res.json({
      success: true,
      data: recommendations
    });
  } catch (error) {
    console.error('Budget adjusted inputs error:', error);
    res.status(500).json({
      success: false,
      message: 'Error calculating budget-adjusted inputs',
      error: error.message
    });
  }
});

// Get cost-saving tips
app.get('/api/cost-saving-tips', (req, res) => {
  try {
    const { budget = 5000, farmSize = 1 } = req.query;

    const tips = recommendationEngine.getCostSavingTips(parseFloat(budget), parseFloat(farmSize));

    res.json({
      success: true,
      data: {
        budget: parseFloat(budget),
        farmSize: parseFloat(farmSize),
        tips: tips
      }
    });
  } catch (error) {
    console.error('Cost saving tips error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching cost-saving tips',
      error: error.message
    });
  }
});

// Get essential tools checklist
app.get('/api/tools-checklist', (req, res) => {
  try {
    const checklist = recommendationEngine.getEssentialToolsChecklist();

    res.json({
      success: true,
      data: checklist
    });
  } catch (error) {
    console.error('Tools checklist error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching tools checklist',
      error: error.message
    });
  }
});

// Get soil improvement plan
app.post('/api/soil-improvement-plan', (req, res) => {
  try {
    const { subCounty, soilType, cropName } = req.body;

    if (!subCounty || !soilType || !cropName) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: subCounty, soilType, cropName'
      });
    }

    const plan = recommendationEngine.getSoilImprovementPlan(subCounty, soilType, cropName);

    res.json({
      success: true,
      data: plan
    });
  } catch (error) {
    console.error('Soil improvement plan error:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating soil improvement plan',
      error: error.message
    });
  }
});

// Get comprehensive farm inputs analysis
app.post('/api/farm-inputs/comprehensive', (req, res) => {
  try {
    const { cropName, subCounty, soilType, budget, farmSize = 1 } = req.body;

    if (!cropName || !budget) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: cropName, budget'
      });
    }

    // Get farm inputs
    const inputs = recommendationEngine.getBudgetAdjustedInputs(cropName, budget, farmSize);
    
    // Get soil improvement plan if soil info provided
    const soilPlan = (subCounty && soilType) ? 
      recommendationEngine.getSoilImprovementPlan(subCounty, soilType, cropName) : 
      null;

    // Get cost-saving tips
    const costSavingTips = recommendationEngine.getCostSavingTips(budget, farmSize);

    // Get tools checklist
    const toolsChecklist = recommendationEngine.getEssentialToolsChecklist();

    res.json({
      success: true,
      data: {
        crop: cropName,
        farmSize,
        budget,
        inputs,
        soilPlan,
        costSavingTips,
        toolsChecklist,
        summary: {
          totalInputCost: inputs.budgetSufficiency.required,
          budgetAvailable: budget,
          budgetStatus: inputs.budgetSufficiency.status,
          essentialInputs: inputs.recommendations.essential.length,
          importantInputs: inputs.recommendations.important.length,
          optionalInputs: inputs.recommendations.optional.length
        }
      }
    });
  } catch (error) {
    console.error('Comprehensive farm inputs error:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating comprehensive farm inputs analysis',
      error: error.message
    });
  }
});

// Register admin routes
app.use('/api', (req, res, next) => {
  // Make dbAsync available to routes
  req.dbAsync = dbAsync;
  next();
}, adminRoutes);

// Register farmer profile routes
app.use('/api', (req, res, next) => {
  // Make dbAsync available to routes
  req.dbAsync = dbAsync;
  next();
}, farmerProfileRoutes);

// Test endpoint
app.get('/api/test', (req, res) => {
  res.json({ 
    success: true,
    message: 'Fahamu Shamba API is working!',
    status: 'OK',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    endpoints: {
      recommendations: [
        'POST /api/recommend',
        'POST /api/analyze-farm'
      ],
      data: [
        'POST /api/soil-assessment',
        'GET /api/market-prices',
        'GET /api/weather-data'
      ],
      farmers: [
        'POST /api/register-farmer',
        'GET /api/farmers',
        'GET /api/sample-farmers',
        'GET /api/predictions'
      ],
      admin: [
        'POST /api/admin/login',
        'POST /api/admin/verify-mfa',
        'POST /api/admin/logout',
        'GET /api/admin/dashboard',
        'GET /api/admin/audit-logs',
        'GET /api/admin/security-logs'
      ],
      testing: [
        'GET /api-tester (API Testing Console)',
        'GET /dashboard (Web Dashboard)',
        'GET /admin (Admin Dashboard)',
        'GET /api/health (Health Check)',
        'GET /api/stats (Statistics)'
      ]
    }
  });
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  db.get('SELECT 1 as test', (err) => {
    if (err) {
      return res.status(503).json({
        success: false,
        status: 'Database connection failed',
        timestamp: new Date().toISOString()
      });
    }
    
    res.json({
      success: true,
      status: 'All systems operational',
      timestamp: new Date().toISOString(),
      uptime: process.uptime()
    });
  });
});

// ==================== HELPER FUNCTIONS ====================
function getLanguage(choice) {
  const languages = { '1': 'english', '2': 'swahili', '3': 'luo' };
  return languages[choice] || 'english';
}

function getTranslation(key, language) {
  const translations = {
    english: {
      select_option: "Select option:",
      get_advice: "Get crop advice",
      about: "About Fahamu Shamba",
      select_subcounty: "Select your sub-county:",
      select_soil: "Select soil type:",
      select_season: "Select season:",
      sandy: "Sandy soil",
      clay: "Clay soil", 
      loam: "Loam soil",
      long_rains: "Long rains",
      short_rains: "Short rains",
      dry: "Dry season",
      recommendation: "We recommend",
      no_recommendation: "Sorry, no recommendation available for your inputs"
    },
    swahili: {
      select_option: "Chagua chaguo:",
      get_advice: "Pata ushauri wa mazao",
      about: "Kuhusu Fahamu Shamba", 
      select_subcounty: "Chagua sub-kaunti yako:",
      select_soil: "Chagua aina ya udongo:",
      select_season: "Chagua msimu:",
      sandy: "Udongo wa mchanga",
      clay: "Udongo wa mfinyanzi",
      loam: "Udongo wa tanuri",
      long_rains: "Mvua nyingi",
      short_rains: "Mvua fupi", 
      dry: "Msimu wa kiangazi",
      recommendation: "Tunapendekeza",
      no_recommendation: "Samahani, hakuna ushauri unaopatikana kwa maelezo yako"
    },
    luo: {
      select_option: "Yier option:",
      get_advice: "Nong'o kit ma idwaro tiyo",
      about: "E kind Fahamu Shamba",
      select_subcounty: "Yier sub-county mada:",
      select_soil: "Yier tongo:",
      select_season: "Yier piny:",
      sandy: "Tongo anyong",
      clay: "Tongo lal",
      loam: "Tongo ber",
      long_rains: "Piny ruodho",
      short_rains: "Piny ruodho machon",
      dry: "Piny kwo",
      recommendation: "Waneno ni",
      no_recommendation: "Mos, onge kit ma wanyalo nongo kodu mose"
    }
  };
  
  return translations[language]?.[key] || key;
}

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\nShutting down gracefully...');
  db.close((err) => {
    if (err) {
      console.error('Error closing database:', err);
    } else {
      console.log('Database connection closed');
    }
    process.exit(0);
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`\n🌱 Fahamu Shamba MVP Server Running\n`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
  
  console.log(`📍 Server: http://localhost:${PORT}\n`);
  
  console.log(`📱 USER INTERFACES:`);
  console.log(`   🏠 Farmer Dashboard: http://localhost:${PORT}/farmer-dashboard`);
  console.log(`   📱 USSD Simulator:   http://localhost:${PORT}/ussd-simulator`);
  console.log(`   🧪 API Tester:       http://localhost:${PORT}/api-tester\n`);
  
  console.log(`🔌 API ENDPOINTS:`);
  console.log(`   POST /api/recommend           - Get crop recommendations`);
  console.log(`   POST /api/analyze-farm        - Full farm analysis`);
  console.log(`   POST /api/soil-assessment     - Soil quality check`);
  console.log(`   GET  /api/market-prices       - Current market prices`);
  console.log(`   GET  /api/weather-data        - Weather conditions`);
  console.log(`   POST /api/register-farmer     - Register new farmer`);
  console.log(`   GET  /api/sample-farmers      - Demo farmer data\n`);

  console.log(`🔐 ADMIN ENDPOINTS:`);
  console.log(`   POST /api/admin/login         - Admin login`);
  console.log(`   POST /api/admin/verify-mfa    - MFA verification`);
  console.log(`   GET  /api/admin/dashboard     - Admin dashboard`);
  console.log(`   GET  /api/admin/audit-logs    - View audit logs`);
  console.log(`   GET  /api/admin/security-logs - View security logs\n`);
  
  console.log(`📊 SYSTEM INFO:`);
  console.log(`   GET  /api/test                - API status`);
  console.log(`   GET  /api/health              - Health check`);
  console.log(`   GET  /api/stats               - System statistics`);
  console.log(`   GET  /api/farmers             - Registered farmers`);
  console.log(`   GET  /api/predictions         - Prediction history\n`);
  
  console.log(`⚙️  Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`🗄️  Database: SQLite (fahamu_shamba.db)`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
  
  console.log(`✨ MVP is ready!`);
  console.log(`   🚀 User Dashboard: http://localhost:${PORT}/farmer-dashboard`);
  console.log(`   🔐 Admin Dashboard: http://localhost:${PORT}/admin\n`);
});