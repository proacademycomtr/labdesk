package com.labdesk.student;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;

import io.socket.client.IO;
import io.socket.client.Socket;

/**
 * Single source of truth for the Socket.IO link to the teacher server.
 * Activities and services register a {@link Listener}; all callbacks arrive on the main thread.
 */
public final class StudentConnection {
    private static final String TAG = "LabDeskConnection";
    private static final StudentConnection INSTANCE = new StudentConnection();

    public interface Listener {
        default void onConnectionChanged(boolean connected, String message) {}
        default void onAnnouncements(List<JSONObject> announcements) {}
        default void onAnnouncement(JSONObject announcement) {}
        default void onChatHistory(List<JSONObject> messages) {}
        default void onChatMessage(JSONObject message) {}
        default void onSharedFiles(List<JSONObject> files) {}
        default void onAssignmentsChanged() {}
        default void onTeacherShareState(boolean active) {}
        default void onTeacherShareFrame(String frame) {}
        default void onFreezeChanged(boolean frozen) {}
        default void onInputLockChanged(boolean locked) {}
        default void onPowerAction(JSONObject payload) {}
        /** Null means the exam policy was cleared. */
        default void onExamPolicy(JSONObject policy) {}
        /** Null means the exam timer was cleared. */
        default void onExamTimer(JSONObject timer) {}
        default void onCaptureProfile(String profile) {}
        default void onScreenRequested() {}
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final CopyOnWriteArrayList<Listener> listeners = new CopyOnWriteArrayList<>();
    private final List<JSONObject> chatHistory = Collections.synchronizedList(new ArrayList<>());
    private final List<JSONObject> sharedFiles = Collections.synchronizedList(new ArrayList<>());
    private final List<JSONObject> activeAnnouncements = Collections.synchronizedList(new ArrayList<>());

    private Socket socket;
    private String serverUrl = "";
    private String studentName = "";
    private String pcName = "";
    private volatile boolean connected = false;
    private volatile boolean manualDisconnect = false;
    private volatile String captureProfile = "thumb";

    private StudentConnection() {}

    public static StudentConnection getInstance() {
        return INSTANCE;
    }

    public static String normalizeUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) {
            return "";
        }
        if (!value.startsWith("http://") && !value.startsWith("https://")) {
            value = "http://" + value;
        }
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        return value;
    }

    public void addListener(Listener listener) {
        if (listener != null && !listeners.contains(listener)) {
            listeners.add(listener);
        }
    }

    public void removeListener(Listener listener) {
        listeners.remove(listener);
    }

    public boolean isConnected() {
        return connected;
    }

    public String getServerUrl() {
        return serverUrl;
    }

    public String getStudentName() {
        return studentName;
    }

    public String getPcName() {
        return pcName;
    }

    public String getCaptureProfile() {
        return captureProfile;
    }

    public List<JSONObject> getChatHistory() {
        synchronized (chatHistory) {
            return new ArrayList<>(chatHistory);
        }
    }

    public List<JSONObject> getSharedFiles() {
        synchronized (sharedFiles) {
            return new ArrayList<>(sharedFiles);
        }
    }

    public List<JSONObject> getActiveAnnouncements() {
        synchronized (activeAnnouncements) {
            return new ArrayList<>(activeAnnouncements);
        }
    }

    public void connect(Context context, String url, String studentNameValue, String pcNameValue) {
        disconnect();
        serverUrl = normalizeUrl(url);
        studentName = studentNameValue == null ? "" : studentNameValue.trim();
        pcName = pcNameValue == null ? "" : pcNameValue.trim();
        manualDisconnect = false;
        connected = false;

        try {
            IO.Options options = new IO.Options();
            options.transports = new String[]{"websocket", "polling"};
            options.reconnection = true;
            options.reconnectionAttempts = Integer.MAX_VALUE;
            options.reconnectionDelay = 1000;
            options.reconnectionDelayMax = 5000;
            options.timeout = 10000;
            options.forceNew = true;

            socket = IO.socket(URI.create(serverUrl), options);
            registerHandlers(socket);
            socket.connect();
        } catch (Exception e) {
            Log.w(TAG, "Socket connect failed", e);
            notifyListeners(l -> l.onConnectionChanged(false, null));
        }
    }

    public void disconnect() {
        manualDisconnect = true;
        connected = false;
        Socket old = socket;
        socket = null;
        if (old != null) {
            try {
                old.off();
                old.disconnect();
                old.close();
            } catch (Exception ignored) {
                // Best effort cleanup.
            }
        }
    }

    private void registerHandlers(Socket s) {
        s.on(Socket.EVENT_CONNECT, args -> {
            if (socket != s) {
                return;
            }
            connected = true;
            manualDisconnect = false;
            emitRegister();
            notifyListeners(l -> l.onConnectionChanged(true, null));
        });

        s.on(Socket.EVENT_DISCONNECT, args -> {
            if (socket != s) {
                return;
            }
            boolean wasConnected = connected;
            connected = false;
            if (!manualDisconnect && wasConnected) {
                notifyListeners(l -> l.onConnectionChanged(false, "disconnected"));
            }
        });

        s.on(Socket.EVENT_CONNECT_ERROR, args -> {
            if (socket != s || connected) {
                return;
            }
            String detail = null;
            if (args != null && args.length > 0 && args[0] != null) {
                detail = String.valueOf(args[0]);
            }
            Log.w(TAG, "connect_error: " + detail);
            if (!manualDisconnect && !everConnected) {
                final String message = detail;
                notifyListeners(l -> l.onConnectionChanged(false, message));
            }
        });

        s.on("announcements-active", args -> {
            JSONArray array = arrayArg(args);
            List<JSONObject> list = toList(array);
            synchronized (activeAnnouncements) {
                activeAnnouncements.clear();
                activeAnnouncements.addAll(list);
            }
            notifyListeners(l -> l.onAnnouncements(list));
        });

        s.on("announcement", args -> {
            JSONObject obj = objectArg(args);
            if (obj != null) {
                synchronized (activeAnnouncements) {
                    activeAnnouncements.add(obj);
                }
                notifyListeners(l -> l.onAnnouncement(obj));
            }
        });

        s.on("chat-history", args -> {
            List<JSONObject> list = toList(arrayArg(args));
            synchronized (chatHistory) {
                chatHistory.clear();
                chatHistory.addAll(list);
            }
            notifyListeners(l -> l.onChatHistory(list));
        });

        s.on("chat-message", args -> {
            JSONObject obj = objectArg(args);
            if (obj == null) {
                return;
            }
            synchronized (chatHistory) {
                String id = obj.optString("id", "");
                boolean exists = false;
                for (JSONObject item : chatHistory) {
                    if (!id.isEmpty() && id.equals(item.optString("id", ""))) {
                        exists = true;
                        break;
                    }
                }
                if (!exists) {
                    chatHistory.add(obj);
                }
            }
            notifyListeners(l -> l.onChatMessage(obj));
        });

        s.on("shared-folder-updated", args -> {
            JSONObject obj = objectArg(args);
            List<JSONObject> list = obj == null ? new ArrayList<>() : toList(obj.optJSONArray("files"));
            synchronized (sharedFiles) {
                sharedFiles.clear();
                sharedFiles.addAll(list);
            }
            notifyListeners(l -> l.onSharedFiles(list));
        });

        s.on("assignment-created", args -> notifyListeners(Listener::onAssignmentsChanged));
        s.on("assignment-updated", args -> notifyListeners(Listener::onAssignmentsChanged));
        s.on("assignment-removed", args -> notifyListeners(Listener::onAssignmentsChanged));

        s.on("teacher-screen-share-state", args -> {
            JSONObject obj = objectArg(args);
            boolean active = obj != null && obj.optBoolean("active", false);
            notifyListeners(l -> l.onTeacherShareState(active));
        });

        s.on("teacher-screen-share-frame", args -> {
            JSONObject obj = objectArg(args);
            String frame = obj == null ? "" : obj.optString("frame", "");
            if (!frame.isEmpty()) {
                notifyListeners(l -> l.onTeacherShareFrame(frame));
            }
        });

        s.on("freeze-screen", args -> notifyListeners(l -> l.onFreezeChanged(true)));
        s.on("unfreeze-screen", args -> notifyListeners(l -> l.onFreezeChanged(false)));

        s.on("input-lock", args -> {
            JSONObject obj = objectArg(args);
            boolean locked = obj != null && obj.optBoolean("locked", false);
            notifyListeners(l -> l.onInputLockChanged(locked));
        });

        s.on("power-action", args -> {
            JSONObject obj = objectArg(args);
            if (obj != null) {
                notifyListeners(l -> l.onPowerAction(obj));
            }
        });

        s.on("exam-policy-update", args -> {
            JSONObject obj = objectArg(args);
            notifyListeners(l -> l.onExamPolicy(obj == null ? new JSONObject() : obj));
        });
        s.on("exam-policy-clear", args -> notifyListeners(l -> l.onExamPolicy(null)));

        s.on("exam-timer-state", args -> {
            JSONObject obj = objectArg(args);
            notifyListeners(l -> l.onExamTimer(obj));
        });
        s.on("exam-timer-clear", args -> notifyListeners(l -> l.onExamTimer(null)));

        s.on("set-capture-profile", args -> {
            JSONObject obj = objectArg(args);
            String profile = obj == null ? "" : obj.optString("profile", "");
            if (!profile.isEmpty()) {
                captureProfile = profile;
                notifyListeners(l -> l.onCaptureProfile(profile));
            }
        });

        s.on("request-student-screen", args -> notifyListeners(Listener::onScreenRequested));
    }

    private volatile boolean everConnected = false;

    private void emitRegister() {
        everConnected = true;
        try {
            JSONObject data = new JSONObject();
            data.put("name", studentName);
            data.put("pcName", pcName);
            data.put("platform", "android");
            data.put("macAddresses", getMacAddresses());
            Socket s = socket;
            if (s != null) {
                s.emit("register-student", data);
            }
        } catch (JSONException e) {
            Log.w(TAG, "register-student payload failed", e);
        }
    }

    private JSONArray getMacAddresses() {
        JSONArray result = new JSONArray();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            if (interfaces == null) {
                return result;
            }
            while (interfaces.hasMoreElements()) {
                NetworkInterface nif = interfaces.nextElement();
                if (nif.isLoopback() || !nif.isUp()) {
                    continue;
                }
                byte[] mac = nif.getHardwareAddress();
                if (mac == null || mac.length != 6) {
                    continue;
                }
                StringBuilder sb = new StringBuilder();
                boolean allZero = true;
                for (int i = 0; i < mac.length; i++) {
                    int value = mac[i] & 0xFF;
                    if (value != 0) {
                        allZero = false;
                    }
                    if (i > 0) {
                        sb.append(':');
                    }
                    sb.append(String.format(Locale.US, "%02X", value));
                }
                if (!allZero) {
                    result.put(sb.toString());
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not read MAC addresses", e);
        }
        return result;
    }

    public void sendChat(String message) {
        try {
            JSONObject data = new JSONObject();
            data.put("to", "all-teachers");
            data.put("message", message);
            data.put("attachments", new JSONArray());
            data.put("type", "chat");
            emit("send-message", data);
        } catch (JSONException ignored) {
            // Should not happen for string payloads.
        }
    }

    public void dismissAnnouncement(String id) {
        synchronized (activeAnnouncements) {
            for (int i = activeAnnouncements.size() - 1; i >= 0; i--) {
                if (id != null && id.equals(activeAnnouncements.get(i).optString("id", ""))) {
                    activeAnnouncements.remove(i);
                }
            }
        }
        try {
            JSONObject data = new JSONObject();
            data.put("id", id);
            emit("announcement-dismiss", data);
        } catch (JSONException ignored) {
            // Ignore malformed id.
        }
    }

    public void sendPowerAck(String commandId, String action, boolean success, String error) {
        try {
            JSONObject data = new JSONObject();
            if (commandId != null) {
                data.put("commandId", commandId);
            }
            data.put("action", action == null ? "" : action);
            data.put("success", success);
            if (error != null) {
                data.put("error", error);
            }
            emit("power-action-ack", data);
        } catch (JSONException ignored) {
            // Ignore.
        }
    }

    public void sendExamAck(JSONObject policy) {
        try {
            JSONObject data = new JSONObject();
            data.put("success", false);
            data.put("unsupported", true);
            data.put("active", false);
            data.put("blockedTargets", 0);
            data.put("internetLock", false);
            data.put("usbLock", false);
            data.put("bluetoothLock", false);
            data.put("wifiTransferLock", false);
            data.put("error", "Android istemcisi işletim sistemi kısıtlarını uygulayamaz");
            data.put("timestamp", System.currentTimeMillis());
            emit("exam-policy-ack", data);
        } catch (JSONException ignored) {
            // Ignore.
        }
    }

    public void sendScreenFrame(String dataUrl, int width) {
        if (!connected || dataUrl == null || dataUrl.isEmpty()) {
            return;
        }
        try {
            JSONObject data = new JSONObject();
            data.put("frame", dataUrl);
            data.put("timestamp", System.currentTimeMillis());
            data.put("size", String.format(Locale.US, "%.2f", dataUrl.length() / (1024.0 * 1024.0)));
            data.put("w", width);
            emit("screen-frame", data);
        } catch (JSONException ignored) {
            // Ignore.
        }
    }

    private void emit(String event, JSONObject data) {
        Socket s = socket;
        if (s != null && connected) {
            s.emit(event, data);
        }
    }

    private void notifyListeners(Consumer<Listener> action) {
        mainHandler.post(() -> {
            for (Listener listener : listeners) {
                try {
                    action.accept(listener);
                } catch (Exception e) {
                    Log.w(TAG, "Listener failed", e);
                }
            }
        });
    }

    private static JSONObject objectArg(Object[] args) {
        if (args != null && args.length > 0 && args[0] instanceof JSONObject) {
            return (JSONObject) args[0];
        }
        return null;
    }

    private static JSONArray arrayArg(Object[] args) {
        if (args != null && args.length > 0 && args[0] instanceof JSONArray) {
            return (JSONArray) args[0];
        }
        return null;
    }

    private static List<JSONObject> toList(JSONArray array) {
        List<JSONObject> list = new ArrayList<>();
        if (array == null) {
            return list;
        }
        for (int i = 0; i < array.length(); i++) {
            JSONObject item = array.optJSONObject(i);
            if (item != null) {
                list.add(item);
            }
        }
        return list;
    }
}
