// Configuration for Lab Management System
// Copy this to config.js and modify as needed

module.exports = {
    // Server Configuration
    server: {
        port: 3000,
        host: '0.0.0.0', // Listen on all network interfaces
        maxConnections: 100,
        timeout: 30000, // 30 seconds
    },

    // Screen Capture Settings
    screenCapture: {
        enabled: true,
        interval: 2000, // milliseconds (2 seconds)
        format: 'png', // 'png' or 'jpg'
        quality: 80, // For jpg only (1-100)
        maxResolution: {
            width: 1920,
            height: 1080
        }
    },

    // Remote Control Settings
    remoteControl: {
        enabled: true,
        allowedCommands: [
            'mouse-move',
            'mouse-click',
            'mouse-double-click',
            'key-press',
            'type-text'
        ],
        throttle: 50 // milliseconds between commands
    },

    // File Upload Settings
    fileUpload: {
        enabled: true,
        maxFileSize: 100 * 1024 * 1024, // 100 MB
        allowedExtensions: [
            '.pdf',
            '.pptx',
            '.docx',
            '.txt',
            '.jpg',
            '.png',
            '.zip'
        ],
        uploadPath: './uploads/',
        deleteAfterDays: 7 // Auto-delete files after 7 days
    },

    // Activity Tracking
    activityTracking: {
        enabled: true,
        logInterval: 10000, // 10 seconds
        trackUrls: false,
        trackApplications: false
    },

    // Database Settings
    database: {
        type: 'sqlite',
        filename: 'lab_management.db',
        autoBackup: false,
        backupPath: './backups/'
    },

    // UI Settings
    ui: {
        teacherApp: {
            theme: 'light', // 'light' or 'dark'
            gridColumns: 3,
            maxStudentsDisplay: 30,
            refreshRate: 2000
        },
        studentApp: {
            minimizeOnConnect: false,
            showActivityLog: true,
            notificationDuration: 3000 // milliseconds
        }
    },

    // Network Settings
    network: {
        enableCORS: true,
        allowedOrigins: '*',
        socketTimeout: 60000,
        reconnectAttempts: 5,
        reconnectDelay: 2000
    },

    // Security Settings (Basic)
    security: {
        requireAuthentication: false, // Not implemented in v1.0
        allowAnonymous: true,
        maxFailedAttempts: 3,
        sessionTimeout: 3600000 // 1 hour
    },

    // Performance Settings
    performance: {
        compressionEnabled: false,
        cacheEnabled: false,
        maxMemoryUsage: 512, // MB per instance
        logLevel: 'info' // 'error', 'warn', 'info', 'debug'
    },

    // Features Toggle
    features: {
        screenSharing: true,
        remoteControl: true,
        fileDistribution: true,
        messaging: true,
        activityLogging: true,
        screenRecording: false, // Not implemented
        voiceChat: false, // Not implemented
        webBlocking: false // Not implemented
    }
};

/* 
  Usage:
  
  1. Copy this file to 'config.js'
  2. Modify settings as needed
  3. In your code:
     const config = require('./config.js');
     const port = config.server.port;
*/
