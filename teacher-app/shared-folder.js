/*
 * LabDesk Teacher — Shared Folder + Announcements.
 *
 * Shared folder:
 *   - Teacher and students upload files. All files are listed for everyone.
 *   - Teacher can delete any file and send an existing file to all or
 *     selected students (uses the existing `receive-file` student flow).
 *
 * Announcements:
 *   - Teacher sends a popup message to all or selected students.
 *   - Students dismiss the popup and the teacher sees how many students read it.
 */
(function () {
    'use strict';

    function t(text) {
        return window.LABDESK_t ? window.LABDESK_t(text) : text;
    }

    function apiBase() {
        return (typeof getEmbeddedApiBase === 'function') ? getEmbeddedApiBase() : 'http://localhost:3001';
    }

    function getSocket() {
        return (typeof socket !== 'undefined' && socket) ? socket : null;
    }

    function fileIcon(name) {
        const ext = (String(name || '').split('.').pop() || '').toLowerCase();
        if (ext === 'pdf') return 'fa-file-pdf';
        if (['doc', 'docx'].includes(ext)) return 'fa-file-word';
        if (['ppt', 'pptx'].includes(ext)) return 'fa-file-powerpoint';
        if (['xls', 'xlsx', 'csv'].includes(ext)) return 'fa-file-excel';
        if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'fa-file-zipper';
        if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return 'fa-file-image';
        if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext)) return 'fa-file-video';
        if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'fa-file-audio';
        if (['txt', 'md', 'rtf'].includes(ext)) return 'fa-file-lines';
        if (['cs', 'js', 'py', 'java', 'c', 'cpp', 'h', 'html', 'css', 'json'].includes(ext)) return 'fa-file-code';
        return 'fa-file';
    }

    function formatSize(bytes) {
        if (typeof formatFileSize === 'function') {
            return formatFileSize(bytes);
        }
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    }

    function relativeTime(value) {
        if (typeof formatRelativeTime === 'function') {
            return formatRelativeTime(value);
        }
        return value ? new Date(value).toLocaleString() : '';
    }

    function getStudentEntries() {
        const map = (typeof connectedStudents !== 'undefined' && connectedStudents) ? connectedStudents : null;
        if (!map) return [];
        return Array.from(map.values()).map((student) => ({
            id: student.student_id || student.id || '',
            name: student.student_name || student.name || 'Student',
            pc: student.workstation_id || student.pcName || ''
        })).filter((student) => student.id).sort((a, b) => {
            return String(a.pc || a.name).localeCompare(String(b.pc || b.name));
        });
    }

    // ===== SHARED FOLDER =====
    let sharedFiles = [];
    let sendFileId = null;

    function renderSharedFiles() {
        const listEl = document.getElementById('sharedFilesList');
        if (!listEl) return;

        if (!sharedFiles.length) {
            listEl.innerHTML = `<div class="sf-empty">${escapeHtml(t('The shared folder is empty. Upload a file to get started.'))}</div>`;
            return;
        }

        listEl.innerHTML = sharedFiles.map((file) => {
            const isStudent = file.uploadedByRole === 'student';
            const uploaderText = isStudent
                ? `${t('Student')}: ${file.uploadedByName || 'Student'}`
                : t('Teacher');
            const originalName = file.originalName || file.storedName || 'file';
            const downloadUrl = `${apiBase()}/download/${encodeURIComponent(file.storedName)}?name=${encodeURIComponent(originalName)}`;
            return `
                <div class="sf-item">
                    <div class="sf-item-icon"><i class="fa-solid ${fileIcon(originalName || file.title)}"></i></div>
                    <div class="sf-item-body">
                        <div class="sf-item-title">${escapeHtml(file.title || originalName)}
                            <span class="sf-badge ${isStudent ? 'student' : ''}">${escapeHtml(uploaderText)}</span>
                        </div>
                        <div class="sf-item-meta">${escapeHtml(originalName)} · ${escapeHtml(formatSize(file.size))}${file.uploadedAt ? ' · ' + escapeHtml(relativeTime(file.uploadedAt)) : ''}</div>
                        ${file.description ? `<div class="sf-item-desc">${escapeHtml(file.description)}</div>` : ''}
                        <div class="sf-item-actions">
                            <a class="sf-btn small" href="${downloadUrl}" download="${escapeHtml(originalName)}"><i class="fa-solid fa-download"></i> ${escapeHtml(t('Download'))}</a>
                            <button class="sf-btn small" type="button" data-action="send" data-file-id="${escapeHtml(file.id)}"><i class="fa-solid fa-paper-plane"></i> ${escapeHtml(t('Send to Students'))}</button>
                            <button class="sf-btn small danger" type="button" data-action="delete" data-file-id="${escapeHtml(file.id)}"><i class="fa-solid fa-trash"></i> ${escapeHtml(t('Delete'))}</button>
                        </div>
                    </div>
                </div>`;
        }).join('');
    }

    async function loadSharedFiles() {
        const listEl = document.getElementById('sharedFilesList');
        try {
            const response = await fetch(`${apiBase()}/api/shared-files`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            sharedFiles = Array.isArray(data.files) ? data.files : [];
            renderSharedFiles();
        } catch (error) {
            if (listEl) {
                listEl.innerHTML = `<div class="sf-empty">${escapeHtml(t('Could not load the shared folder'))}: ${escapeHtml(error.message)}</div>`;
            }
        }
    }

    async function uploadSharedFile() {
        const fileInput = document.getElementById('sharedFileInput');
        const titleInput = document.getElementById('sharedFileTitle');
        const uploadBtn = document.getElementById('sharedFileUploadBtn');
        const file = fileInput && fileInput.files && fileInput.files[0];
        if (!file) {
            showNotification(t('Please choose a file first'), 'warning');
            return;
        }

        const formData = new FormData();
        formData.append('file', file);
        formData.append('title', ((titleInput && titleInput.value) || '').trim() || file.name);
        formData.append('uploaderRole', 'teacher');
        formData.append('uploaderName', (typeof teacherName === 'string' && teacherName) ? teacherName : 'Teacher');

        try {
            if (uploadBtn) uploadBtn.disabled = true;
            const response = await fetch(`${apiBase()}/api/shared-files`, { method: 'POST', body: formData });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
            if (fileInput) fileInput.value = '';
            if (titleInput) titleInput.value = '';
            showNotification(t('File uploaded to the shared folder'), 'success');
            await loadSharedFiles();
        } catch (error) {
            showNotification(`${t('Upload failed')}: ${error.message}`, 'danger');
        } finally {
            if (uploadBtn) uploadBtn.disabled = false;
        }
    }

    async function deleteSharedFile(fileId) {
        const file = sharedFiles.find((f) => f.id === fileId);
        if (!file) return;
        const label = file.title || file.originalName || '';
        if (!window.confirm(`${t('Delete this file from the shared folder?')}\n${label}`)) return;

        try {
            const response = await fetch(`${apiBase()}/api/shared-files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            showNotification(t('File deleted'), 'success');
            await loadSharedFiles();
        } catch (error) {
            showNotification(`${t('Delete failed')}: ${error.message}`, 'danger');
        }
    }

    function renderSendTargetList() {
        const listEl = document.getElementById('sharedSendTargetList');
        if (!listEl) return;
        const students = getStudentEntries();
        if (!students.length) {
            listEl.innerHTML = `<div class="sf-empty">${escapeHtml(t('No students are connected right now.'))}</div>`;
            return;
        }
        listEl.innerHTML = students.map((student) => `
            <label class="sf-target-row">
                <input type="checkbox" checked data-student-id="${escapeHtml(student.id)}">
                <span>${escapeHtml(student.name)}</span>
                <span class="pc">${escapeHtml(student.pc)}</span>
            </label>`).join('');
        listEl.querySelectorAll('input[type="checkbox"]').forEach((checkbox) => {
            checkbox.addEventListener('change', syncSendAllCheckbox);
        });
    }

    function syncSendAllCheckbox() {
        const allCheckbox = document.getElementById('sharedSendAllCheckbox');
        const boxes = Array.from(document.querySelectorAll('#sharedSendTargetList input[type="checkbox"]'));
        if (!allCheckbox) return;
        allCheckbox.checked = boxes.length > 0 && boxes.every((box) => box.checked);
    }

    function openSendModal(fileId) {
        const file = sharedFiles.find((f) => f.id === fileId);
        if (!file) return;
        sendFileId = fileId;

        const nameEl = document.getElementById('sharedSendFileName');
        if (nameEl) nameEl.textContent = file.title || file.originalName || '';
        const allCheckbox = document.getElementById('sharedSendAllCheckbox');
        if (allCheckbox) allCheckbox.checked = true;
        renderSendTargetList();

        const modal = document.getElementById('sharedSendModal');
        if (modal) modal.classList.add('active');
    }

    function closeSendModal() {
        const modal = document.getElementById('sharedSendModal');
        if (modal) modal.classList.remove('active');
        sendFileId = null;
    }

    function confirmSendSharedFile() {
        const file = sharedFiles.find((f) => f.id === sendFileId);
        if (!file) return;
        const activeSocket = getSocket();
        if (!activeSocket || !activeSocket.connected) {
            showNotification(t('Connect to the server first'), 'warning');
            return;
        }

        const allCheckbox = document.getElementById('sharedSendAllCheckbox');
        const boxes = Array.from(document.querySelectorAll('#sharedSendTargetList input[type="checkbox"]'));
        const selectedIds = boxes.filter((box) => box.checked).map((box) => box.getAttribute('data-student-id')).filter(Boolean);
        if (!allCheckbox || !allCheckbox.checked) {
            if (selectedIds.length === 0) {
                showNotification(t('Pick at least one student'), 'warning');
                return;
            }
        }

        const targetStudents = (allCheckbox && allCheckbox.checked) ? 'all' : selectedIds;
        activeSocket.emit('send-shared-file', { fileId: file.id, targetStudents });
        closeSendModal();
    }

    // ===== ANNOUNCEMENTS =====
    let announcements = [];

    function renderTargetPicker() {
        const picker = document.getElementById('announcementTargetPicker');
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
            return `
                <label class="sf-target-row">
                    <input type="checkbox" ${checked ? 'checked' : ''} data-student-id="${escapeHtml(student.id)}">
                    <span>${escapeHtml(student.name)}</span>
                    <span class="pc">${escapeHtml(student.pc)}</span>
                </label>`;
        }).join('');
    }

    function renderAnnouncements() {
        const listEl = document.getElementById('announcementsList');
        if (!listEl) return;

        if (!announcements.length) {
            listEl.innerHTML = `<div class="sf-empty">${escapeHtml(t('No announcements sent yet.'))}</div>`;
            return;
        }

        listEl.innerHTML = announcements.map((item) => {
            const targetCount = Number(item.targetCount) || (Array.isArray(item.targetIds) ? item.targetIds.length : 0);
            const scopeLabel = item.scope === 'selected'
                ? `${t('Selected students')} (${targetCount})`
                : t('All students');
            const when = relativeTime(new Date(Number(item.createdAt) || Date.now()).toISOString());
            return `
                <div class="sf-ann-item">
                    <div class="sf-ann-head">
                        <div>
                            <div class="sf-ann-title">${escapeHtml(item.title || t('Announcement'))}</div>
                            <div class="sf-ann-meta">${escapeHtml(when)} · ${escapeHtml(item.senderName || '')} · ${escapeHtml(scopeLabel)}</div>
                        </div>
                        <span class="sf-badge">${escapeHtml(t('Read by'))}: ${Number(item.readCount) || 0}</span>
                    </div>
                    <div class="sf-ann-message">${escapeHtml(item.message || '')}</div>
                </div>`;
        }).join('');
    }

    async function refreshAnnouncements() {
        try {
            const response = await fetch(`${apiBase()}/api/announcements`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            announcements = Array.isArray(data.announcements) ? data.announcements : [];
            renderAnnouncements();
        } catch (_error) {
            // Socket events keep the list updated; the REST refresh is a fallback.
        }
    }

    function upsertAnnouncement(item) {
        if (!item || !item.id) return;
        const index = announcements.findIndex((a) => a.id === item.id);
        if (index >= 0) {
            announcements[index] = item;
        } else {
            announcements.unshift(item);
        }
        announcements.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        if (announcements.length > 50) announcements = announcements.slice(0, 50);
        renderAnnouncements();
    }

    function sendAnnouncement() {
        const activeSocket = getSocket();
        if (!activeSocket || !activeSocket.connected) {
            showNotification(t('Connect to the server first'), 'warning');
            return;
        }

        const titleEl = document.getElementById('announcementTitle');
        const messageEl = document.getElementById('announcementMessage');
        const durationEl = document.getElementById('announcementDuration');
        const title = ((titleEl && titleEl.value) || '').trim();
        const message = ((messageEl && messageEl.value) || '').trim();
        if (!message) {
            showNotification(t('Message is required'), 'warning');
            return;
        }

        const scopeInput = document.querySelector('input[name="announcementTarget"]:checked');
        const scope = scopeInput ? scopeInput.value : 'all';
        let targetStudents = 'all';
        if (scope === 'selected') {
            const selectedIds = Array.from(document.querySelectorAll('#announcementTargetPicker input[type="checkbox"]:checked'))
                .map((box) => box.getAttribute('data-student-id'))
                .filter(Boolean);
            if (selectedIds.length === 0) {
                showNotification(t('Pick at least one student'), 'warning');
                return;
            }
            targetStudents = selectedIds;
        }

        activeSocket.emit('announcement-send', {
            title,
            message,
            durationSec: Number(durationEl && durationEl.value) || 0,
            targetStudents
        });
    }

    // ===== Hooks called from renderer.js socket handlers =====
    window.ldOnSharedFolderUpdated = function (payload) {
        sharedFiles = Array.isArray(payload && payload.files) ? payload.files : [];
        renderSharedFiles();
    };
    window.ldLoadSharedFiles = loadSharedFiles;
    window.ldRefreshSharedFolder = function () {
        renderSharedFiles();
        renderTargetPicker();
    };
    window.ldOnSharedFileSendResult = function (payload) {
        if (!payload) return;
        if (payload.ok) {
            showNotification(`${t('Sent to')} ${Number(payload.count) || 0} ${t('student(s)')}`, 'success');
        } else {
            showNotification(`${t('Could not send file')}: ${payload.error || ''}`, 'danger');
        }
    };

    window.ldRefreshAnnouncements = refreshAnnouncements;
    window.ldInitAnnouncementTargets = function () {
        renderTargetPicker();
        renderAnnouncements();
    };
    window.ldOnAnnouncementsList = function (list) {
        announcements = Array.isArray(list) ? list : [];
        renderAnnouncements();
    };
    window.ldOnAnnouncementSent = function (payload) {
        if (payload && payload.announcement) {
            upsertAnnouncement(payload.announcement);
        }
        const recipients = payload && typeof payload.recipients === 'number' ? payload.recipients : 0;
        showNotification(`${t('Announcement sent')} (${recipients} ${t('student(s)')})`, 'success');
        const titleEl = document.getElementById('announcementTitle');
        const messageEl = document.getElementById('announcementMessage');
        if (titleEl) titleEl.value = '';
        if (messageEl) messageEl.value = '';
    };
    window.ldOnAnnouncementUpdated = function (payload) {
        if (payload && payload.announcement) {
            upsertAnnouncement(payload.announcement);
        }
    };
    window.ldOnAnnouncementAck = function (payload) {
        if (!payload) return;
        if (typeof addLog === 'function') {
            addLog(`${t('Announcement opened by')} ${payload.studentName || 'Student'}`);
        }
    };
    window.ldOnAnnouncementError = function (payload) {
        showNotification(`${t('Could not send announcement')}: ${(payload && payload.error) || ''}`, 'danger');
    };

    // ===== DOM wiring =====
    document.addEventListener('DOMContentLoaded', () => { /* elements exist before scripts run at end of body */ });

    (function wireEvents() {
        const uploadBtn = document.getElementById('sharedFileUploadBtn');
        if (uploadBtn) uploadBtn.addEventListener('click', uploadSharedFile);

        const refreshBtn = document.getElementById('sharedFilesRefreshBtn');
        if (refreshBtn) refreshBtn.addEventListener('click', loadSharedFiles);

        const listEl = document.getElementById('sharedFilesList');
        if (listEl) {
            listEl.addEventListener('click', (event) => {
                const button = event.target.closest('button[data-action]');
                if (!button) return;
                const fileId = button.getAttribute('data-file-id');
                if (button.getAttribute('data-action') === 'send') openSendModal(fileId);
                if (button.getAttribute('data-action') === 'delete') deleteSharedFile(fileId);
            });
        }

        const allCheckbox = document.getElementById('sharedSendAllCheckbox');
        if (allCheckbox) {
            allCheckbox.addEventListener('change', () => {
                const boxes = document.querySelectorAll('#sharedSendTargetList input[type="checkbox"]');
                boxes.forEach((box) => { box.checked = allCheckbox.checked; });
            });
        }
        const cancelSendBtn = document.getElementById('sharedSendCancelBtn');
        if (cancelSendBtn) cancelSendBtn.addEventListener('click', closeSendModal);
        const confirmSendBtn = document.getElementById('sharedSendConfirmBtn');
        if (confirmSendBtn) confirmSendBtn.addEventListener('click', confirmSendSharedFile);
        const sendModal = document.getElementById('sharedSendModal');
        if (sendModal) {
            sendModal.addEventListener('click', (event) => {
                if (event.target === sendModal) closeSendModal();
            });
        }

        const sendAnnouncementBtn = document.getElementById('announcementSendBtn');
        if (sendAnnouncementBtn) sendAnnouncementBtn.addEventListener('click', sendAnnouncement);
        const refreshAnnouncementsBtn = document.getElementById('announcementsRefreshBtn');
        if (refreshAnnouncementsBtn) refreshAnnouncementsBtn.addEventListener('click', refreshAnnouncements);

        document.querySelectorAll('input[name="announcementTarget"]').forEach((radio) => {
            radio.addEventListener('change', () => {
                const picker = document.getElementById('announcementTargetPicker');
                if (!picker) return;
                picker.classList.toggle('active', radio.value === 'selected' && radio.checked);
                if (radio.value === 'selected' && radio.checked) renderTargetPicker();
            });
        });
    })();
})();
