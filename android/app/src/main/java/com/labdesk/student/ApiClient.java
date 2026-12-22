package com.labdesk.student;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.OpenableColumns;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;

/** Small HTTP client for the LabDesk REST endpoints used by the Android student app. */
public final class ApiClient {
    private static final int CONNECT_TIMEOUT_MS = 10000;
    private static final int READ_TIMEOUT_MS = 60000;
    private static final long MAX_UPLOAD_BYTES = 90L * 1024 * 1024;

    private ApiClient() {}

    public static class ApiException extends IOException {
        public final int status;

        public ApiException(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    public static class UploadFile {
        public final String name;
        public final String mimeType;
        public final byte[] bytes;

        public UploadFile(String name, String mimeType, byte[] bytes) {
            this.name = name;
            this.mimeType = mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType;
            this.bytes = bytes;
        }
    }

    public static JSONObject getJson(String url) throws IOException, JSONException {
        return request(url, "GET", null, null);
    }

    public static JSONObject uploadSharedFile(String baseUrl, String studentName, String pcName, UploadFile file)
            throws IOException, JSONException {
        MultipartBody body = new MultipartBody();
        body.addField("uploaderRole", "student");
        body.addField("uploaderName", studentName);
        body.addField("uploaderPc", pcName);
        body.addField("title", stripExtension(file.name));
        body.addFile("file", file);
        return request(baseUrl + "/api/shared-files", "POST", body.toBytes(), body.contentType());
    }

    public static JSONObject submitAssignment(String baseUrl, String assignmentId, String pcName,
                                              String studentName, List<UploadFile> files)
            throws IOException, JSONException {
        MultipartBody body = new MultipartBody();
        body.addField("pcName", pcName);
        body.addField("studentName", studentName);
        for (UploadFile file : files) {
            body.addFile("files", file);
        }
        String encodedId = URLEncoder.encode(assignmentId, "UTF-8").replace("+", "%20");
        return request(baseUrl + "/api/assignments/" + encodedId + "/submit", "POST",
                body.toBytes(), body.contentType());
    }

    public static UploadFile readFile(Context context, Uri uri) throws IOException {
        String name = "file";
        String mime = context.getContentResolver().getType(uri);
        try (Cursor cursor = context.getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) {
                    String display = cursor.getString(index);
                    if (display != null && !display.trim().isEmpty()) {
                        name = display.trim();
                    }
                }
            }
        } catch (Exception ignored) {
            // Fall back to a generic name.
        }
        try (InputStream in = context.getContentResolver().openInputStream(uri)) {
            if (in == null) {
                throw new IOException("Could not open the selected file");
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            long total = 0;
            int read;
            while ((read = in.read(buffer)) != -1) {
                total += read;
                if (total > MAX_UPLOAD_BYTES) {
                    throw new IOException("File is too large (max 90 MB)");
                }
                out.write(buffer, 0, read);
            }
            return new UploadFile(name, mime, out.toByteArray());
        }
    }

    public static String getFileName(Context context, Uri uri) {
        try (Cursor cursor = context.getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) {
                    String display = cursor.getString(index);
                    if (display != null && !display.trim().isEmpty()) {
                        return display.trim();
                    }
                }
            }
        } catch (Exception ignored) {
            // Fall through.
        }
        return "file";
    }

    public static File download(Context context, String url, String filename) throws IOException {
        String safeName = filename == null ? "file" : filename.replaceAll("[^A-Za-z0-9._-]", "_");
        if (safeName.isEmpty()) {
            safeName = "file";
        }
        File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) {
            dir = new File(context.getFilesDir(), "downloads");
        }
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("Could not create the download folder");
        }
        File target = new File(dir, safeName);
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setRequestMethod("GET");
        int status = conn.getResponseCode();
        if (status >= 400) {
            conn.disconnect();
            throw new ApiException(status, "HTTP " + status);
        }
        try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(target)) {
            byte[] buffer = new byte[16 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
        } finally {
            conn.disconnect();
        }
        return target;
    }

    private static JSONObject request(String url, String method, byte[] body, String contentType)
            throws IOException, JSONException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setRequestMethod(method);
        if (body != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", contentType);
            conn.setFixedLengthStreamingMode(body.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body);
            }
        }
        int status = conn.getResponseCode();
        InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        String text = stream == null ? "" : new String(readAll(stream), StandardCharsets.UTF_8);
        conn.disconnect();
        JSONObject json;
        try {
            json = text.trim().isEmpty() ? new JSONObject() : new JSONObject(text);
        } catch (JSONException e) {
            if (status >= 400) {
                throw new ApiException(status, "HTTP " + status);
            }
            throw e;
        }
        if (status >= 400) {
            throw new ApiException(status, json.optString("error", "HTTP " + status));
        }
        return json;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        try (InputStream stream = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int read;
            while ((read = stream.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    private static String stripExtension(String name) {
        if (name == null) {
            return "";
        }
        int dot = name.lastIndexOf('.');
        return dot > 0 ? name.substring(0, dot) : name;
    }

    private static final class MultipartBody {
        private final String boundary = "----LabDeskBoundary" + System.currentTimeMillis();
        private final ByteArrayOutputStream out = new ByteArrayOutputStream();

        String contentType() {
            return "multipart/form-data; boundary=" + boundary;
        }

        void addField(String name, String value) {
            try {
                out.write(("--" + boundary + "\r\n").getBytes(StandardCharsets.UTF_8));
                out.write(("Content-Disposition: form-data; name=\"" + escape(name) + "\"\r\n\r\n")
                        .getBytes(StandardCharsets.UTF_8));
                out.write((value == null ? "" : value).getBytes(StandardCharsets.UTF_8));
                out.write("\r\n".getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {
                // ByteArrayOutputStream never throws IOException.
            }
        }

        void addFile(String fieldName, UploadFile file) {
            try {
                out.write(("--" + boundary + "\r\n").getBytes(StandardCharsets.UTF_8));
                out.write(("Content-Disposition: form-data; name=\"" + escape(fieldName)
                        + "\"; filename=\"" + escape(file.name) + "\"\r\n").getBytes(StandardCharsets.UTF_8));
                out.write(("Content-Type: " + file.mimeType + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
                out.write(file.bytes);
                out.write("\r\n".getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {
                // ByteArrayOutputStream never throws IOException.
            }
        }

        byte[] toBytes() {
            try {
                out.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {
                // ByteArrayOutputStream never throws IOException.
            }
            return out.toByteArray();
        }

        private static String escape(String value) {
            return value == null ? "" : value.replace("\"", "_").replace("\r", "").replace("\n", "");
        }
    }
}
