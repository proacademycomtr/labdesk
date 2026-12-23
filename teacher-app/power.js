/*
 * ProDesk Teacher — Power Management.
 *
 * Sends remote power actions (shutdown, restart, log off) to all or selected
 * students. Also sends Wake-on-LAN magic packets to turn off/asleep PCs on.
 */
(function () {
    'use strict';

    function t(text) {
        return window.PRODESK_t ? window.PRODESK_t(text) : text;
    }

    function getSocket() {
        return (typeof socket !== 'undefined' && socket) ? socket : null;
    }

    function getStudentEntries() {
        const map = (typeof connectedStudents !== 'undefined' && connectedStudents) ? connectedStudents : null;
        if (!map) return [];
        return Array.from(map.values()).map((student) => ({
            id: student.student_id || student.id || '',
            name: student.student_name || student.name || 'Student',
            pc: student.workstation_id || student.pcName || '',
            macs: Array.isArray(student.mac_addresses)
                ? student.mac_addresses
                : (Array.isArray(student.macAddresses) ? student.macAddresses : [])
        })).filter((student) => student.id).sort((a, b) => {
            return String(a.pc || a.name).localeCompare(String(b.pc || b.name));
        });
    }

    const ACTION_LABELS = {
        shutdown: 'Shut Down',
        restart: 'Restart',
        logoff: 'Log Off'
    };

    function actionLabel(action) {
        return t(ACTION_LABELS[action] || action);
    }

    function getScopeSelection() {
        const scopeInput = document.querySelector('input[name="powerTarget"]:checked');
        const scope = scopeInput ? scopeInput.value : 'all';
        if (scope === 'all') {
            return { scope, ids: [] };
        }
        const ids = Array.from(document.querySelectorAll('#powerTargetPicker input[type="checkbox"]:checked'))
            .map((box) => box.getAttribute('data-student-id'))
            .filter(Boolean);
        return { scope, ids };
    }

    function renderTargetPicker() {
        const picker = document.getElementById('powerTargetPicker');
        if (!picker) return;

        const previouslyChecked = new Set(
            Array.from(picker.querySelectorAll('input[type="checkbox"]:checked')).map((box) => box.getAttribute('data-student-id'))
        );
        const hadRows = picker.querySelectorAll('input[type="checkbox"]').length > 0;
        const students = getStudentEntries();

        if (!students.length) {
            picker.innerHTML = `<div class="sf-empty">${escapeHtml(t('No students are connected right now.'))}</div>`;
            return;
        }

        picker.innerHTML = students.map((student) => {
            const checked = !hadRows || previouslyChecked.has(student.id);
            const macText = student.macs.length ? student.macs.join(', ') : t('No MAC');
            return `
                <label class="sf-target-row">
                    <input type="checkbox" ${checked ? 'checked' : ''} data-student-id="${escapeHtml(student.id)}">
                    <span>${escapeHtml(student.name)}</span>
                    <span class="pc">${escapeHtml(student.pc)}${macText ? ' · ' + escapeHtml(macText) : ''}</span>
                </label>`;
        }).join('');
    }

    function renderWakeInfo() {
        const infoEl = document.getElementById('powerWakeTargetsInfo');
        if (!infoEl) return;
        const { scope, ids } = getScopeSelection();
        const students = getStudentEntries();
        const considered = scope === 'all' ? students : students.filter((s) => ids.includes(s.id));
        const macs = [];
        considered.forEach((student) => (student.macs || []).forEach((mac) => {
            if (!macs.includes(mac)) macs.push(mac);
        }));
        if (considered.length === 0) {
            infoEl.textContent = scope === 'selected'
                ? t('Pick at least one student')
                : t('No students are connected right now.');
            return;
        }
        if (macs.length === 0) {
            infoEl.textContent = t('No MAC address found for selected students');
            return;
        }
        infoEl.textContent = `${macs.length} ${t('MAC address(es)')}: ${macs.slice(0, 6).join(', ')}${macs.length > 6 ? '…' : ''}`;
    }

    // ===== HISTORY =====
    let powerLog = [];

    function renderPowerLog() {
        const historyEl = document.getElementById('powerHistory');
        const emptyEl = document.getElementById('powerLogEmpty');
        if (!historyEl) return;
        if (!powerLog.length) {
            historyEl.innerHTML = '';
            if (emptyEl) emptyEl.style.display = 'block';
            return;
        }
        if (emptyEl) emptyEl.style.display = 'none';
        historyEl.innerHTML = powerLog.map((entry) => {
            const time = (typeof formatRelativeTime === 'function') ? formatRelativeTime(new Date(entry.at).toISOString()) : '';
            if (entry.kind === 'wake') {
                return `
                    <div class="sf-ann-item">
                        <div class="sf-ann-head">
                            <div class="sf-ann-title"><i class="fa-solid fa-plug-circle-bolt"></i> ${escapeHtml(t('Wake-on-LAN'))}</div>
                            <span class="sf-badge">${escapeHtml(time)}</span>
                        </div>
                        <div class="sf-ann-meta">${escapeHtml(`${entry.count} ${t('MAC address(es)')}`)}</div>
                    </div>`;
            }
            return `
                <div class="sf-ann-item">
                    <div class="sf-ann-head">
                        <div class="sf-ann-title"><i class="fa-solid fa-power-off"></i> ${escapeHtml(actionLabel(entry.action))}</div>
                        <span class="sf-badge">${escapeHtml(time)}</span>
                    </div>
                    <div class="sf-ann-meta">${escapeHtml(`${entry.count} ${t('student(s)')}`)}</div>
                </div>`;
        }).join('');
    }

    function addPowerLog(entry) {
        powerLog.unshift(entry);
        if (powerLog.length > 25) powerLog = powerLog.slice(0, 25);
        renderPowerLog();
    }

    // ===== POWER ACTIONS =====
    function sendPowerAction(action) {
        const activeSocket = getSocket();
        if (!activeSocket || !activeSocket.connected) {
            showNotification(t('Connect to the server first'), 'warning');
            return;
        }

        const { scope, ids } = getScopeSelection();
        if (scope === 'selected' && ids.length === 0) {
            showNotification(t('Pick at least one student'), 'warning');
            return;
        }
        const totalStudents = getStudentEntries().length;
        const count = scope === 'all' ? totalStudents : ids.length;
        if (count === 0) {
            showNotification(t('No students are connected right now.'), 'warning');
            return;
        }

        const label = actionLabel(action);
        if (!window.confirm(`${label} — ${count} ${t('student(s)')}\n${t('Are you sure?')}`)) {
            return;
        }

        const delayEl = document.getElementById('powerDelaySelect');
        const delaySec = Number(delayEl && delayEl.value) || 0;
        activeSocket.emit('power-action', {
            action,
            delaySec,
            targetStudents: scope === 'all' ? 'all' : ids
        });
    }

    // ===== WAKE-ON-LAN =====
    function isValidMac(value) {
        const compact = String(value || '').trim();
        return /^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(compact) || /^[0-9a-fA-F]{12}$/.test(compact);
    }

    function parseExtraMacs() {
        const textarea = document.getElementById('powerWakeMacs');
        const raw = textarea ? textarea.value : '';
        return raw.split(/[\s,;]+/).map((value) => value.trim()).filter(Boolean);
    }

    function sendWakeOnLanAction() {
        const activeSocket = getSocket();
        if (!activeSocket || !activeSocket.connected) {
            showNotification(t('Connect to the server first'), 'warning');
            return;
        }

        const { scope, ids } = getScopeSelection();
        if (scope === 'selected' && ids.length === 0) {
            showNotification(t('Pick at least one student'), 'warning');
            return;
        }

        const extraMacs = parseExtraMacs();
        if (extraMacs.some((mac) => !isValidMac(mac))) {
            showNotification(t('Invalid MAC address'), 'warning');
            return;
        }

        const students = getStudentEntries();
        const considered = scope === 'all' ? students : students.filter((student) => ids.includes(student.id));
        const macSet = new Set();
        considered.forEach((student) => (student.macs || []).forEach((mac) => macSet.add(String(mac).toUpperCase().replace(/-/g, ':'))));
        extraMacs.forEach((mac) => macSet.add(mac.toUpperCase().replace(/-/g, ':')));

        if (macSet.size === 0) {
            showNotification(t('No MAC address found for selected students'), 'warning');
            return;
        }

        const uniqueMacs = Array.from(macSet);
        const confirmText = `${t('Send Wake-on-LAN to')} ${uniqueMacs.length} ${t('MAC address(es)')}?\n${uniqueMacs.join(', ')}`;
        if (!window.confirm(confirmText)) {
            return;
        }

        activeSocket.emit('wake-on-lan', {
            targetStudents: scope === 'all' ? 'all' : ids,
            macs: extraMacs
        });
    }

    // ===== Hooks called from renderer.js =====
    window.ldRefreshPower = function () {
        renderTargetPicker();
        renderWakeInfo();
        renderPowerLog();
    };
    window.ldOnPowerResult = function (payload) {
        if (!payload) return;
        if (payload.ok) {
            showNotification(`${t('Power action sent to')} ${Number(payload.count) || 0} ${t('student(s)')}`, 'success');
            if (payload.commandId && !powerLog.some((entry) => entry.commandId === payload.commandId)) {
                addPowerLog({ kind: 'power', action: payload.action, count: Number(payload.count) || 0, at: Date.now(), commandId: payload.commandId });
            }
        } else {
            showNotification(`${t('Could not send power action')}: ${payload.error || ''}`, 'danger');
        }
    };
    window.ldOnPowerSent = function (payload) {
        if (!payload) return;
        const activeSocket = getSocket();
        if (activeSocket && payload.sourceTeacherId === activeSocket.id) {
            return; // already logged from power-action-result
        }
        addPowerLog({ kind: 'power', action: payload.action, count: Number(payload.count) || 0, at: Date.now(), commandId: payload.commandId });
    };
    window.ldOnPowerAck = function (payload) {
        if (!payload || payload.success === false) return;
        if (typeof addLog === 'function') {
            addLog(`${t('Power action received by')} ${payload.studentName || 'Student'}`);
        }
    };
    window.ldOnWakeResult = function (payload) {
        if (!payload) return;
        if (payload.ok) {
            const sentCount = Array.isArray(payload.sent) ? payload.sent.length : 0;
            showNotification(`${t('Wake-on-LAN packet sent')}: ${sentCount}`, 'success');
            addPowerLog({ kind: 'wake', count: sentCount, at: Date.now() });
        } else {
            showNotification(`${t('Wake-on-LAN failed')}: ${payload.error || ''}`, 'danger');
        }
    };

    // ===== DOM wiring =====
    (function wireEvents() {
        const shutdownBtn = document.getElementById('powerShutdownBtn');
        if (shutdownBtn) shutdownBtn.addEventListener('click', () => sendPowerAction('shutdown'));
        const restartBtn = document.getElementById('powerRestartBtn');
        if (restartBtn) restartBtn.addEventListener('click', () => sendPowerAction('restart'));
        const logoffBtn = document.getElementById('powerLogoffBtn');
        if (logoffBtn) logoffBtn.addEventListener('click', () => sendPowerAction('logoff'));

        const wakeBtn = document.getElementById('powerWakeBtn');
        if (wakeBtn) wakeBtn.addEventListener('click', sendWakeOnLanAction);

        const refreshBtn = document.getElementById('powerRefreshBtn');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => {
                renderTargetPicker();
                renderWakeInfo();
                renderPowerLog();
            });
        }

        document.querySelectorAll('input[name="powerTarget"]').forEach((radio) => {
            radio.addEventListener('change', () => {
                const picker = document.getElementById('powerTargetPicker');
                if (picker) {
                    picker.classList.toggle('active', radio.value === 'selected' && radio.checked);
                    if (radio.value === 'selected' && radio.checked) renderTargetPicker();
                }
                renderWakeInfo();
            });
        });

        const picker = document.getElementById('powerTargetPicker');
        if (picker) {
            picker.addEventListener('change', (event) => {
                if (event.target && event.target.matches('input[type="checkbox"]')) renderWakeInfo();
            });
        }
    })();
})();
