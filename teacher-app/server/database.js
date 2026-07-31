const path = require('path');
const fs = require('fs');
const BetterSqlite3 = require('better-sqlite3');

// `better-sqlite3` is synchronous and ships prebuilt Electron binaries, so we
// don't need a native compiler when packaging the app. We expose the same
// callback-style API the rest of the server already calls — the callbacks
// simply fire synchronously after each operation.

class Database {
    constructor(options = {}) {
        const dataDir = options.dataDir
            || process.env.LABDESK_DATA_DIR
            || __dirname;

        try {
            fs.mkdirSync(dataDir, { recursive: true });
        } catch (_e) { /* ignore */ }

        const dbPath = path.join(dataDir, 'lab_management.db');

        try {
            this.db = new BetterSqlite3(dbPath);
            this.db.pragma('journal_mode = WAL');
            this.db.pragma('foreign_keys = ON');
            console.log('Database connected successfully:', dbPath);
            this.initializeTables();
        } catch (err) {
            console.error('Error opening database:', err);
            throw err;
        }
    }

    initializeTables() {
        try {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE NOT NULL,
                    password TEXT NOT NULL,
                    role TEXT NOT NULL,
                    name TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    teacher_id INTEGER,
                    session_name TEXT,
                    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    ended_at DATETIME,
                    FOREIGN KEY (teacher_id) REFERENCES users(id)
                );

                CREATE TABLE IF NOT EXISTS activity_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    student_id INTEGER,
                    session_id INTEGER,
                    activity_type TEXT,
                    activity_data TEXT,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (student_id) REFERENCES users(id),
                    FOREIGN KEY (session_id) REFERENCES sessions(id)
                );

                CREATE TABLE IF NOT EXISTS files (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    filename TEXT NOT NULL,
                    original_name TEXT NOT NULL,
                    file_size INTEGER,
                    uploaded_by INTEGER,
                    uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (uploaded_by) REFERENCES users(id)
                );

                CREATE TABLE IF NOT EXISTS student_workstations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    student_id TEXT UNIQUE,
                    student_name TEXT,
                    workstation_id TEXT,
                    status TEXT DEFAULT 'offline',
                    current_app TEXT,
                    cpu_usage REAL,
                    ram_usage REAL,
                    disk_usage REAL,
                    screen_share_active INTEGER DEFAULT 0,
                    last_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
                    connected_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            console.log('All database tables initialized');
        } catch (err) {
            console.error('Error initializing database tables:', err);
        }
    }

    _runWrite(sql, params, callback) {
        try {
            const info = this.db.prepare(sql).run(...(params || []));
            if (typeof callback === 'function') {
                const ctx = {
                    lastID: info.lastInsertRowid,
                    changes: info.changes
                };
                callback.call(ctx, null);
            }
            return info;
        } catch (err) {
            if (typeof callback === 'function') {
                callback(err);
            }
            throw err;
        }
    }

    _runGet(sql, params, callback) {
        try {
            const row = this.db.prepare(sql).get(...(params || []));
            if (typeof callback === 'function') {
                callback(null, row);
            }
            return row;
        } catch (err) {
            if (typeof callback === 'function') {
                callback(err);
            }
            throw err;
        }
    }

    _runAll(sql, params, callback) {
        try {
            const rows = this.db.prepare(sql).all(...(params || []));
            if (typeof callback === 'function') {
                callback(null, rows);
            }
            return rows;
        } catch (err) {
            if (typeof callback === 'function') {
                callback(err);
            }
            throw err;
        }
    }

    createUser(username, password, role, name, callback) {
        return this._runWrite(
            'INSERT INTO users (username, password, role, name) VALUES (?, ?, ?, ?)',
            [username, password, role, name],
            callback
        );
    }

    getUserByUsername(username, callback) {
        return this._runGet(
            'SELECT * FROM users WHERE username = ?',
            [username],
            callback
        );
    }

    createSession(teacherId, sessionName, callback) {
        return this._runWrite(
            'INSERT INTO sessions (teacher_id, session_name) VALUES (?, ?)',
            [teacherId, sessionName],
            callback
        );
    }

    endSession(sessionId, callback) {
        return this._runWrite(
            'UPDATE sessions SET ended_at = CURRENT_TIMESTAMP WHERE id = ?',
            [sessionId],
            callback
        );
    }

    logActivity(studentId, sessionId, activityType, activityData, callback) {
        return this._runWrite(
            'INSERT INTO activity_logs (student_id, session_id, activity_type, activity_data) VALUES (?, ?, ?, ?)',
            [studentId, sessionId, activityType, activityData],
            callback
        );
    }

    saveFileInfo(filename, originalName, fileSize, uploadedBy, callback) {
        return this._runWrite(
            'INSERT INTO files (filename, original_name, file_size, uploaded_by) VALUES (?, ?, ?, ?)',
            [filename, originalName, fileSize, uploadedBy],
            callback
        );
    }

    updateOrCreateWorkstation(studentId, studentName, workstationId, callback) {
        return this._runWrite(
            `INSERT OR REPLACE INTO student_workstations
             (student_id, student_name, workstation_id, status, last_seen, connected_at)
             VALUES (?, ?, ?, 'online', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            [studentId, studentName, workstationId],
            callback
        );
    }

    updateWorkstationStatus(studentId, status, callback) {
        return this._runWrite(
            `UPDATE student_workstations SET status = ?, last_seen = CURRENT_TIMESTAMP WHERE student_id = ?`,
            [status, studentId],
            callback
        );
    }

    updateWorkstationApp(studentId, appName, callback) {
        return this._runWrite(
            `UPDATE student_workstations SET current_app = ?, last_seen = CURRENT_TIMESTAMP WHERE student_id = ?`,
            [appName, studentId],
            callback
        );
    }

    updateWorkstationResources(studentId, cpuUsage, ramUsage, diskUsage, callback) {
        return this._runWrite(
            `UPDATE student_workstations SET cpu_usage = ?, ram_usage = ?, disk_usage = ? WHERE student_id = ?`,
            [cpuUsage, ramUsage, diskUsage, studentId],
            callback
        );
    }

    getAllWorkstations(callback) {
        return this._runAll(
            `SELECT * FROM student_workstations ORDER BY student_name ASC`,
            [],
            callback
        );
    }

    getWorkstationById(studentId, callback) {
        return this._runGet(
            `SELECT * FROM student_workstations WHERE student_id = ?`,
            [studentId],
            callback
        );
    }

    getWorkstationsByStatus(status, callback) {
        return this._runAll(
            `SELECT * FROM student_workstations WHERE status = ? ORDER BY student_name ASC`,
            [status],
            callback
        );
    }

    close() {
        try {
            if (this.db && this.db.open) {
                this.db.close();
                console.log('Database connection closed');
            }
        } catch (err) {
            console.error('Error closing database:', err);
        }
    }
}

module.exports = Database;
