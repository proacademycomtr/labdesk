package com.labdesk.student;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.Locale;

/** Captures the device screen with MediaProjection and streams JPEG frames to the teacher. */
public class ScreenCaptureService extends Service implements StudentConnection.Listener {
    private static final String TAG = "LabDeskCapture";
    public static final String ACTION_START = "com.labdesk.student.action.START_CAPTURE";
    public static final String ACTION_STOP = "com.labdesk.student.action.STOP_CAPTURE";
    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_RESULT_DATA = "data";
    private static final String CHANNEL_ID = "labdesk_capture";
    private static final int NOTIFICATION_ID = 1002;

    private static volatile boolean running = false;

    private MediaProjection mediaProjection;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;
    private HandlerThread captureThread;
    private Handler captureHandler;
    private int captureWidth;
    private int captureHeight;
    private int captureDensity;
    private long lastFrameAt = 0;

    public static boolean isRunning() {
        return running;
    }

    private final MediaProjection.Callback projectionCallback = new MediaProjection.Callback() {
        @Override
        public void onStop() {
            stopSelf();
        }
    };

    private final Runnable captureRunnable = new Runnable() {
        @Override
        public void run() {
            if (!running) {
                return;
            }
            captureFrame();
            if (running && captureHandler != null) {
                captureHandler.postDelayed(this, intervalForProfile(StudentConnection.getInstance().getCaptureProfile()));
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, getString(R.string.notification_channel_capture), NotificationManager.IMPORTANCE_LOW);
            manager.createNotificationChannel(channel);
        }
        StudentConnection.getInstance().addListener(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!ACTION_START.equals(action)) {
            return START_NOT_STICKY;
        }
        if (running) {
            return START_NOT_STICKY;
        }

        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0);
        Intent resultData;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class);
        } else {
            resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA);
        }
        if (resultData == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        Intent stopIntent = new Intent(this, ScreenCaptureService.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(this, 2, stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(getString(R.string.notification_capture_title))
                .setContentText(getString(R.string.notification_capture_text))
                .setOngoing(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .addAction(0, getString(R.string.action_stop), stopPending)
                .build();
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification,
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                            ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION : 0);
        } catch (Exception e) {
            Log.w(TAG, "Could not start screen capture foreground service", e);
            stopSelf();
            return START_NOT_STICKY;
        }

        try {
            startProjection(resultCode, resultData);
            running = true;
        } catch (Exception e) {
            Log.w(TAG, "Could not start MediaProjection", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_NOT_STICKY;
    }

    private void startProjection(int resultCode, Intent resultData) {
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (manager == null) {
            throw new IllegalStateException("MediaProjectionManager is missing");
        }
        WindowManager windowManager = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        DisplayMetrics metrics = new DisplayMetrics();
        if (windowManager != null && windowManager.getDefaultDisplay() != null) {
            windowManager.getDefaultDisplay().getRealMetrics(metrics);
        }
        captureWidth = Math.max(1, metrics.widthPixels);
        captureHeight = Math.max(1, metrics.heightPixels);
        captureDensity = Math.max(1, metrics.densityDpi);

        captureThread = new HandlerThread("LabDeskScreenCapture");
        captureThread.start();
        captureHandler = new Handler(captureThread.getLooper());

        mediaProjection = manager.getMediaProjection(resultCode, resultData);
        if (mediaProjection == null) {
            throw new IllegalStateException("MediaProjection could not be created");
        }
        mediaProjection.registerCallback(projectionCallback, captureHandler);

        imageReader = ImageReader.newInstance(captureWidth, captureHeight, PixelFormat.RGBA_8888, 2);
        virtualDisplay = mediaProjection.createVirtualDisplay(
                "LabDeskScreen",
                captureWidth,
                captureHeight,
                captureDensity,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                captureHandler);

        captureHandler.post(captureRunnable);
    }

    private void captureFrame() {
        Image image = null;
        Bitmap raw = null;
        Bitmap cropped = null;
        Bitmap scaled = null;
        try {
            image = imageReader.acquireLatestImage();
            if (image == null) {
                return;
            }
            long now = SystemClock.elapsedRealtime();
            if (now - lastFrameAt < 250) {
                return;
            }
            lastFrameAt = now;

            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer buffer = plane.getBuffer();
            buffer.rewind();
            int pixelStride = plane.getPixelStride();
            int rowStride = plane.getRowStride();
            int rowPadding = rowStride - pixelStride * captureWidth;
            int bitmapWidth = captureWidth + Math.max(0, rowPadding) / pixelStride;

            raw = Bitmap.createBitmap(bitmapWidth, captureHeight, Bitmap.Config.ARGB_8888);
            raw.copyPixelsFromBuffer(buffer);
            cropped = Bitmap.createBitmap(raw, 0, 0, captureWidth, captureHeight);

            String profile = StudentConnection.getInstance().getCaptureProfile();
            int targetWidth = targetWidthForProfile(profile);
            int quality = qualityForProfile(profile);
            int outputWidth;
            if (captureWidth > targetWidth) {
                int targetHeight = Math.max(1, Math.round(captureHeight * (targetWidth / (float) captureWidth)));
                scaled = Bitmap.createScaledBitmap(cropped, targetWidth, targetHeight, true);
                outputWidth = targetWidth;
            } else {
                scaled = cropped;
                outputWidth = captureWidth;
            }

            ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
            if (!scaled.compress(Bitmap.CompressFormat.JPEG, quality, jpeg)) {
                return;
            }
            String base64 = Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP);
            String dataUrl = "data:image/jpeg;base64," + base64;
            StudentConnection.getInstance().sendScreenFrame(dataUrl, outputWidth);
        } catch (Exception e) {
            Log.w(TAG, "Frame capture failed", e);
        } finally {
            if (image != null) {
                try {
                    image.close();
                } catch (Exception ignored) {
                    // Ignore.
                }
            }
            if (raw != null && !raw.isRecycled()) {
                raw.recycle();
            }
            if (scaled != null && scaled != cropped && !scaled.isRecycled()) {
                scaled.recycle();
            }
            if (cropped != null && cropped != scaled && !cropped.isRecycled()) {
                cropped.recycle();
            }
        }
    }

    private static int targetWidthForProfile(String profile) {
        if ("detail".equals(profile) || "record".equals(profile)) {
            return 1280;
        }
        if ("grid".equals(profile)) {
            return 960;
        }
        return 640;
    }

    private static int qualityForProfile(String profile) {
        if ("detail".equals(profile)) {
            return 75;
        }
        if ("record".equals(profile)) {
            return 70;
        }
        if ("grid".equals(profile)) {
            return 65;
        }
        return 55;
    }

    private static long intervalForProfile(String profile) {
        if ("detail".equals(profile)) {
            return 900;
        }
        if ("record".equals(profile)) {
            return 800;
        }
        if ("grid".equals(profile)) {
            return 1200;
        }
        return 1500;
    }

    @Override
    public void onCaptureProfile(String profile) {
        if (captureHandler != null && running) {
            captureHandler.removeCallbacks(captureRunnable);
            captureHandler.post(captureRunnable);
        }
    }

    @Override
    public void onScreenRequested() {
        if (captureHandler != null && running) {
            captureHandler.removeCallbacks(captureRunnable);
            captureHandler.post(captureRunnable);
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        StudentConnection.getInstance().removeListener(this);
        if (captureHandler != null) {
            captureHandler.removeCallbacksAndMessages(null);
        }
        if (virtualDisplay != null) {
            try {
                virtualDisplay.release();
            } catch (Exception ignored) {
                // Ignore.
            }
            virtualDisplay = null;
        }
        if (imageReader != null) {
            try {
                imageReader.close();
            } catch (Exception ignored) {
                // Ignore.
            }
            imageReader = null;
        }
        if (mediaProjection != null) {
            try {
                mediaProjection.unregisterCallback(projectionCallback);
                mediaProjection.stop();
            } catch (Exception ignored) {
                // Ignore.
            }
            mediaProjection = null;
        }
        if (captureThread != null) {
            captureThread.quitSafely();
            captureThread = null;
        }
        captureHandler = null;
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
