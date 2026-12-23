package com.prodesk.student;

import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.text.TextUtils;
import android.util.Base64;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.tabs.TabLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.net.URLEncoder;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class DashboardActivity extends AppCompatActivity implements StudentConnection.Listener {
    private static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;

    private StudentConnection connection;
    private String serverUrl = "";
    private String studentName = "";
    private String pcName = "";
    private boolean manualDisconnect = false;

    private TextView statusText;
    private TextView examBanner;
    private TabLayout tabLayout;
    private LinearLayout overlay;
    private TextView overlayTitle;
    private TextView overlayMessage;

    private ScrollView chatScroll;
    private LinearLayout chatMessagesContainer;
    private EditText chatInput;
    private MaterialButton sendButton;
    private LinearLayout sharedContainer;
    private LinearLayout assignmentsContainer;
    private TextView shareStatusText;
    private MaterialButton startShareButton;
    private MaterialButton stopShareButton;

    private final List<JSONObject> chatMessages = new ArrayList<>();
    private final List<JSONObject> sharedFiles = new ArrayList<>();
    private final List<JSONObject> assignments = new ArrayList<>();
    private final Set<String> announcedIds = new HashSet<>();
    private final ArrayDeque<JSONObject> announcementQueue = new ArrayDeque<>();
    private AlertDialog announcementDialog;

    private AlertDialog teacherShareDialog;
    private ImageView teacherShareImage;
    private TextView teacherShareText;
    private long lastTeacherFrameAt = 0;
    private boolean teacherShareActive = false;

    private boolean frozen = false;
    private boolean inputLocked = false;
    private boolean examActive = false;
    private String lastExamAckSig = null;
    private boolean examTimerPresent = false;
    private boolean examTimerPaused = false;
    private int examRemainingSeconds = 0;
    private long examTimerEndElapsed = 0;

    private String pendingAssignmentId = null;

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private final Runnable examTimerTick = new Runnable() {
        @Override
        public void run() {
            if (!examTimerPresent) {
                return;
            }
            if (!examTimerPaused) {
                long leftMs = examTimerEndElapsed - SystemClock.elapsedRealtime();
                examRemainingSeconds = (int) Math.max(0, Math.ceil(leftMs / 1000.0));
            }
            updateExamBanner();
            if (!examTimerPaused && examRemainingSeconds > 0) {
                mainHandler.postDelayed(this, 1000);
            }
        }
    };

    private final ActivityResultLauncher<Intent> screenShareLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> {
                if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                    Intent service = new Intent(this, ScreenCaptureService.class)
                            .setAction(ScreenCaptureService.ACTION_START)
                            .putExtra(ScreenCaptureService.EXTRA_RESULT_CODE, result.getResultCode())
                            .putExtra(ScreenCaptureService.EXTRA_RESULT_DATA, result.getData());
                    try {
                        ContextCompat.startForegroundService(this, service);
                    } catch (Exception e) {
                        toast(getString(R.string.screen_share_denied));
                    }
                } else {
                    toast(getString(R.string.screen_share_denied));
                }
                updateShareUi();
            });

    private final ActivityResultLauncher<String[]> sharePickerLauncher = registerForActivityResult(
            new ActivityResultContracts.OpenDocument(), uri -> {
                if (uri != null) {
                    uploadSharedFile(uri);
                }
            });

    private final ActivityResultLauncher<String[]> submitPickerLauncher = registerForActivityResult(
            new ActivityResultContracts.OpenMultipleDocuments(), uris -> {
                if (uris != null && !uris.isEmpty()) {
                    submitSelectedFiles(uris);
                } else {
                    pendingAssignmentId = null;
                }
            });

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        connection = StudentConnection.getInstance();
        if (!connection.isConnected()) {
            startActivity(new Intent(this, MainActivity.class));
            finish();
            return;
        }
        serverUrl = connection.getServerUrl();
        studentName = connection.getStudentName();
        pcName = connection.getPcName();

        setContentView(R.layout.activity_dashboard);
        statusText = findViewById(R.id.statusText);
        examBanner = findViewById(R.id.examBanner);
        tabLayout = findViewById(R.id.tabLayout);
        overlay = findViewById(R.id.overlay);
        overlayTitle = findViewById(R.id.overlayTitle);
        overlayMessage = findViewById(R.id.overlayMessage);
        ViewGroup tabContent = findViewById(R.id.tabContent);

        View[] views = new View[]{
                buildChatView(),
                buildSharedView(),
                buildAssignmentsView(),
                buildDeviceView()
        };
        String[] titles = new String[]{
                getString(R.string.tab_chat),
                getString(R.string.tab_shared),
                getString(R.string.tab_assignments),
                getString(R.string.tab_device)
        };
        for (int i = 0; i < views.length; i++) {
            tabContent.addView(views[i], new ViewGroup.LayoutParams(MATCH, MATCH));
            views[i].setVisibility(i == 0 ? View.VISIBLE : View.GONE);
            tabLayout.addTab(tabLayout.newTab().setText(titles[i]));
        }
        tabLayout.addOnTabSelectedListener(new TabLayout.OnTabSelectedListener() {
            @Override
            public void onTabSelected(TabLayout.Tab tab) {
                int index = tab.getPosition();
                for (int j = 0; j < views.length; j++) {
                    views[j].setVisibility(j == index ? View.VISIBLE : View.GONE);
                }
            }

            @Override
            public void onTabUnselected(TabLayout.Tab tab) {}

            @Override
            public void onTabReselected(TabLayout.Tab tab) {}
        });

        statusText.setText(R.string.conn_connected);
        statusText.setTextColor(getColor(R.color.status_ok));
        statusText.setText(getString(R.string.device_account, studentName, pcName));
    }

    @Override
    protected void onStart() {
        super.onStart();
        connection.addListener(this);

        chatMessages.clear();
        chatMessages.addAll(connection.getChatHistory());
        rebuildChat();

        sharedFiles.clear();
        sharedFiles.addAll(connection.getSharedFiles());
        renderSharedFiles();

        for (JSONObject announcement : connection.getActiveAnnouncements()) {
            enqueueAnnouncement(announcement);
        }

        loadAssignments();
        updateShareUi();
        updateOverlay();
        updateExamBanner();
    }

    @Override
    protected void onStop() {
        super.onStop();
        connection.removeListener(this);
    }

    @Override
    protected void onDestroy() {
        manualDisconnect = true;
        mainHandler.removeCallbacksAndMessages(null);
        ioExecutor.shutdownNow();
        if (announcementDialog != null && announcementDialog.isShowing()) {
            announcementDialog.dismiss();
        }
        if (teacherShareDialog != null && teacherShareDialog.isShowing()) {
            teacherShareDialog.dismiss();
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (frozen || inputLocked || examActive) {
            return;
        }
        super.onBackPressed();
    }

    // ===== Views =====

    private View buildChatView() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);

        chatScroll = new ScrollView(this);
        chatMessagesContainer = new LinearLayout(this);
        chatMessagesContainer.setOrientation(LinearLayout.VERTICAL);
        chatMessagesContainer.setPadding(dp(12), dp(12), dp(12), dp(12));
        chatScroll.addView(chatMessagesContainer, new ScrollView.LayoutParams(MATCH, WRAP));
        root.addView(chatScroll, new LinearLayout.LayoutParams(MATCH, 0, 1f));

        LinearLayout inputRow = new LinearLayout(this);
        inputRow.setOrientation(LinearLayout.HORIZONTAL);
        inputRow.setPadding(dp(8), dp(8), dp(8), dp(8));
        chatInput = new EditText(this);
        chatInput.setHint(R.string.chat_hint);
        chatInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        chatInput.setMaxLines(4);
        inputRow.addView(chatInput, new LinearLayout.LayoutParams(0, WRAP, 1f));
        sendButton = new MaterialButton(this);
        sendButton.setText(R.string.btn_send);
        sendButton.setOnClickListener(v -> sendChatMessage());
        inputRow.addView(sendButton);
        root.addView(inputRow);
        return root;
    }

    private View buildSharedView() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setPadding(dp(12), dp(12), dp(12), dp(4));
        MaterialButton uploadButton = new MaterialButton(this);
        uploadButton.setText(R.string.btn_upload);
        uploadButton.setOnClickListener(v -> sharePickerLauncher.launch(new String[]{"*/*"}));
        toolbar.addView(uploadButton, new LinearLayout.LayoutParams(0, WRAP, 1f));
        MaterialButton refreshButton = new MaterialButton(this, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle);
        refreshButton.setText(R.string.btn_refresh);
        refreshButton.setOnClickListener(v -> refreshSharedFiles());
        LinearLayout.LayoutParams refreshParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        refreshParams.setMarginStart(dp(8));
        toolbar.addView(refreshButton, refreshParams);
        root.addView(toolbar);

        ScrollView scroll = new ScrollView(this);
        sharedContainer = new LinearLayout(this);
        sharedContainer.setOrientation(LinearLayout.VERTICAL);
        sharedContainer.setPadding(dp(12), dp(4), dp(12), dp(12));
        scroll.addView(sharedContainer, new ScrollView.LayoutParams(MATCH, WRAP));
        root.addView(scroll, new LinearLayout.LayoutParams(MATCH, 0, 1f));
        return root;
    }

    private View buildAssignmentsView() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setPadding(dp(12), dp(12), dp(12), dp(4));
        MaterialButton refreshButton = new MaterialButton(this);
        refreshButton.setText(R.string.btn_refresh);
        refreshButton.setOnClickListener(v -> loadAssignments());
        toolbar.addView(refreshButton);
        root.addView(toolbar);

        ScrollView scroll = new ScrollView(this);
        assignmentsContainer = new LinearLayout(this);
        assignmentsContainer.setOrientation(LinearLayout.VERTICAL);
        assignmentsContainer.setPadding(dp(12), dp(4), dp(12), dp(12));
        scroll.addView(assignmentsContainer, new ScrollView.LayoutParams(MATCH, WRAP));
        root.addView(scroll, new LinearLayout.LayoutParams(MATCH, 0, 1f));
        return root;
    }

    private View buildDeviceView() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(16), dp(16), dp(24));
        scroll.addView(root, new ScrollView.LayoutParams(MATCH, WRAP));

        root.addView(heading(getString(R.string.device_screen_title)));
        root.addView(body(getString(R.string.device_screen_desc)));
        shareStatusText = body(getString(R.string.screen_share_inactive));
        shareStatusText.setPadding(0, dp(8), 0, dp(8));
        root.addView(shareStatusText);

        startShareButton = new MaterialButton(this);
        startShareButton.setText(R.string.btn_start_share);
        startShareButton.setOnClickListener(v -> requestScreenShare());
        root.addView(startShareButton, fullWidth());

        stopShareButton = new MaterialButton(this, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle);
        stopShareButton.setText(R.string.btn_stop_share);
        stopShareButton.setOnClickListener(v -> stopScreenShare());
        LinearLayout.LayoutParams stopParams = fullWidth();
        stopParams.topMargin = dp(8);
        root.addView(stopShareButton, stopParams);

        root.addView(spacer(24));
        root.addView(heading(getString(R.string.device_info_title)));
        root.addView(body(getString(R.string.device_server, serverUrl)));
        root.addView(body(getString(R.string.device_account, studentName, pcName)));

        root.addView(spacer(20));
        root.addView(heading(getString(R.string.device_note_title)));
        root.addView(body(getString(R.string.device_note)));

        root.addView(spacer(24));
        MaterialButton disconnectButton = new MaterialButton(this, null,
                com.google.android.material.R.attr.materialButtonOutlinedStyle);
        disconnectButton.setText(R.string.btn_disconnect);
        disconnectButton.setOnClickListener(v -> disconnectAndExit());
        root.addView(disconnectButton, fullWidth());
        return scroll;
    }

    private TextView heading(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        view.setTypeface(Typeface.DEFAULT_BOLD);
        view.setPadding(0, dp(8), 0, dp(4));
        return view;
    }

    private TextView body(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        view.setLineSpacing(0, 1.15f);
        view.setPadding(0, dp(4), 0, dp(4));
        return view;
    }

    private TextView label(String text) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        view.setTypeface(Typeface.DEFAULT_BOLD);
        return view;
    }

    private View spacer(int heightDp) {
        View view = new View(this);
        view.setLayoutParams(new LinearLayout.LayoutParams(MATCH, dp(heightDp)));
        return view;
    }

    private LinearLayout.LayoutParams fullWidth() {
        return new LinearLayout.LayoutParams(MATCH, WRAP);
    }

    private int dp(int value) {
        return Ui.dp(this, value);
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    // ===== Chat =====

    private void sendChatMessage() {
        String text = chatInput.getText() == null ? "" : chatInput.getText().toString().trim();
        if (text.isEmpty()) {
            return;
        }
        connection.sendChat(text);
        chatInput.setText("");
    }

    private void rebuildChat() {
        if (chatMessagesContainer == null) {
            return;
        }
        chatMessagesContainer.removeAllViews();
        if (chatMessages.isEmpty()) {
            TextView empty = body(getString(R.string.chat_empty));
            chatMessagesContainer.addView(empty);
        } else {
            for (JSONObject message : chatMessages) {
                chatMessagesContainer.addView(chatRow(message));
            }
        }
        chatScroll.post(() -> chatScroll.fullScroll(View.FOCUS_DOWN));
    }

    private View chatRow(JSONObject message) {
        boolean own = message.optBoolean("isOwnMessage", false);
        String sender = own ? getString(R.string.chat_you) : message.optString("fromName", "?");
        String time = Ui.formatChatTime(message.optLong("timestamp", 0));
        String text = message.optString("message", "");

        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(6), dp(6), dp(6), dp(6));

        TextView header = new TextView(this);
        header.setText(sender + (time.isEmpty() ? "" : " · " + time));
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        header.setTypeface(Typeface.DEFAULT_BOLD);
        header.setTextColor(own ? getColor(R.color.brand_primary) : Color.DKGRAY);
        container.addView(header);

        TextView textView = new TextView(this);
        textView.setText(text);
        textView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        textView.setTextIsSelectable(true);
        container.addView(textView);
        return container;
    }

    // ===== Shared files =====

    private void refreshSharedFiles() {
        ioExecutor.execute(() -> {
            try {
                JSONObject json = ApiClient.getJson(serverUrl + "/api/shared-files");
                JSONArray array = json.optJSONArray("files");
                List<JSONObject> list = new ArrayList<>();
                if (array != null) {
                    for (int i = 0; i < array.length(); i++) {
                        JSONObject item = array.optJSONObject(i);
                        if (item != null) {
                            list.add(item);
                        }
                    }
                }
                mainHandler.post(() -> {
                    sharedFiles.clear();
                    sharedFiles.addAll(list);
                    renderSharedFiles();
                });
            } catch (Exception e) {
                mainHandler.post(() -> toast(getString(R.string.download_failed)));
            }
        });
    }

    private void renderSharedFiles() {
        if (sharedContainer == null) {
            return;
        }
        sharedContainer.removeAllViews();
        if (sharedFiles.isEmpty()) {
            sharedContainer.addView(body(getString(R.string.shared_empty)));
            return;
        }
        for (JSONObject file : sharedFiles) {
            sharedContainer.addView(sharedRow(file));
        }
    }

    private View sharedRow(JSONObject file) {
        MaterialCardView card = new MaterialCardView(this);
        card.setRadius(dp(10));
        card.setCardElevation(dp(1));
        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(MATCH, WRAP);
        cardParams.bottomMargin = dp(10);
        card.setLayoutParams(cardParams);

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(14), dp(14), dp(14), dp(12));

        String title = file.optString("title", file.optString("originalName", "File"));
        content.addView(label(title));

        String uploader = file.optString("uploadedByName", "");
        String meta = uploader + " · " + Ui.formatBytes(file.optLong("size", 0))
                + " · " + Ui.formatDate(file.optString("uploadedAt", ""));
        TextView metaView = body(meta);
        metaView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        metaView.setTextColor(Color.DKGRAY);
        content.addView(metaView);

        String description = file.optString("description", "");
        if (!TextUtils.isEmpty(description)) {
            content.addView(body(description));
        }

        final String id = file.optString("id", "");
        final String originalName = file.optString("originalName", title);
        MaterialButton downloadButton = new MaterialButton(this);
        downloadButton.setText(R.string.btn_download);
        downloadButton.setOnClickListener(v -> downloadSharedFile(id, originalName));
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        buttonParams.topMargin = dp(8);
        content.addView(downloadButton, buttonParams);

        card.addView(content);
        return card;
    }

    private void downloadSharedFile(String id, String filename) {
        if (id.isEmpty()) {
            return;
        }
        final Context appContext = getApplicationContext();
        final String url = serverUrl + "/api/shared-files/" + Uri.encode(id) + "/download";
        ioExecutor.execute(() -> {
            try {
                File saved = ApiClient.download(appContext, url, filename);
                mainHandler.post(() -> {
                    toast(getString(R.string.download_done, saved.getName()));
                    openDownloadedFile(saved);
                });
            } catch (Exception e) {
                mainHandler.post(() -> toast(getString(R.string.download_failed)));
            }
        });
    }

    private void openDownloadedFile(File file) {
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
            String name = file.getName();
            String mime = "application/octet-stream";
            int dot = name.lastIndexOf('.');
            if (dot >= 0) {
                String ext = name.substring(dot + 1).toLowerCase();
                String detected = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (detected != null) {
                    mime = detected;
                }
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mime);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(intent);
        } catch (Exception ignored) {
            // No viewer app; the toast already showed where the file was saved.
        }
    }

    private void uploadSharedFile(Uri uri) {
        toast(getString(R.string.shared_uploading));
        final Context appContext = getApplicationContext();
        ioExecutor.execute(() -> {
            try {
                ApiClient.UploadFile file = ApiClient.readFile(appContext, uri);
                ApiClient.uploadSharedFile(serverUrl, studentName, pcName, file);
                mainHandler.post(() -> toast(getString(R.string.shared_uploaded)));
            } catch (Exception e) {
                final String message = messageOf(e);
                mainHandler.post(() -> toast(getString(R.string.upload_failed, message)));
            }
        });
    }

    // ===== Assignments =====

    private void loadAssignments() {
        ioExecutor.execute(() -> {
            try {
                String encodedPc = URLEncoder.encode(pcName, "UTF-8");
                JSONObject json = ApiClient.getJson(serverUrl + "/api/assignments?pcName=" + encodedPc);
                JSONArray array = json.optJSONArray("assignments");
                List<JSONObject> list = new ArrayList<>();
                if (array != null) {
                    for (int i = 0; i < array.length(); i++) {
                        JSONObject item = array.optJSONObject(i);
                        if (item != null) {
                            list.add(item);
                        }
                    }
                }
                mainHandler.post(() -> {
                    assignments.clear();
                    assignments.addAll(list);
                    renderAssignments();
                });
            } catch (Exception e) {
                final String message = messageOf(e);
                mainHandler.post(() -> {
                    if (assignmentsContainer != null && assignments.isEmpty()) {
                        assignmentsContainer.removeAllViews();
                        assignmentsContainer.addView(body(getString(R.string.assignments_load_failed, message)));
                    }
                });
            }
        });
    }

    private void renderAssignments() {
        if (assignmentsContainer == null) {
            return;
        }
        assignmentsContainer.removeAllViews();
        if (assignments.isEmpty()) {
            assignmentsContainer.addView(body(getString(R.string.assignments_empty)));
            return;
        }
        for (JSONObject assignment : assignments) {
            assignmentsContainer.addView(assignmentRow(assignment));
        }
    }

    private View assignmentRow(JSONObject assignment) {
        MaterialCardView card = new MaterialCardView(this);
        card.setRadius(dp(10));
        card.setCardElevation(dp(1));
        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(MATCH, WRAP);
        cardParams.bottomMargin = dp(10);
        card.setLayoutParams(cardParams);

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(14), dp(14), dp(14), dp(12));

        content.addView(label(assignment.optString("title", "Assignment")));

        String description = assignment.optString("description", "");
        if (!TextUtils.isEmpty(description)) {
            content.addView(body(description));
        }

        String deadline = assignment.isNull("deadline") ? "" : assignment.optString("deadline", "");
        TextView deadlineView = body(TextUtils.isEmpty(deadline)
                ? getString(R.string.assignment_no_due)
                : getString(R.string.assignment_due, Ui.formatDate(deadline)));
        content.addView(deadlineView);

        JSONArray allowed = assignment.optJSONArray("allowedExtensions");
        if (allowed != null && allowed.length() > 0) {
            List<String> parts = new ArrayList<>();
            for (int i = 0; i < allowed.length(); i++) {
                parts.add(allowed.optString(i));
            }
            content.addView(body(getString(R.string.assignment_allowed, TextUtils.join(", ", parts))));
        }

        boolean unlimitedAttempts = assignment.isNull("attemptsLeft");
        String attemptsText = unlimitedAttempts
                ? getString(R.string.assignment_unlimited)
                : getString(R.string.assignment_left, String.valueOf(assignment.optInt("attemptsLeft", 0)));
        content.addView(body(attemptsText));

        JSONObject submission = assignment.optJSONObject("mySubmission");
        String submittedText;
        if (submission != null) {
            submittedText = getString(R.string.assignment_submitted, Ui.formatDate(submission.optString("submittedAt", "")));
            if (submission.optBoolean("late", false)) {
                submittedText += " (" + getString(R.string.assignment_late) + ")";
            }
        } else {
            submittedText = getString(R.string.assignment_not_submitted);
        }
        content.addView(body(submittedText));

        boolean attemptsExhausted = !unlimitedAttempts && assignment.optInt("attemptsLeft", 0) <= 0;
        boolean pastDueNoLate = assignment.optBoolean("isPastDue", false) && !assignment.optBoolean("allowLate", true);
        final String assignmentId = assignment.optString("id", "");
        MaterialButton submitButton = new MaterialButton(this);
        submitButton.setText(R.string.btn_submit);
        submitButton.setEnabled(!assignmentId.isEmpty() && !attemptsExhausted && !pastDueNoLate);
        submitButton.setOnClickListener(v -> {
            pendingAssignmentId = assignmentId;
            submitPickerLauncher.launch(new String[]{"*/*"});
        });
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        buttonParams.topMargin = dp(8);
        content.addView(submitButton, buttonParams);

        card.addView(content);
        return card;
    }

    private void submitSelectedFiles(List<Uri> uris) {
        final String assignmentId = pendingAssignmentId;
        pendingAssignmentId = null;
        if (assignmentId == null) {
            return;
        }
        JSONObject assignment = null;
        for (JSONObject item : assignments) {
            if (assignmentId.equals(item.optString("id", ""))) {
                assignment = item;
                break;
            }
        }
        boolean allowMultiple = assignment != null && assignment.optBoolean("allowMultiple", false);
        List<Uri> chosen = new ArrayList<>(uris);
        if (!allowMultiple && chosen.size() > 1) {
            chosen = new ArrayList<>(chosen.subList(0, 1));
        }
        final List<Uri> filesToSend = chosen;
        final Context appContext = getApplicationContext();
        toast(getString(R.string.shared_uploading));
        ioExecutor.execute(() -> {
            try {
                List<ApiClient.UploadFile> files = new ArrayList<>();
                for (Uri uri : filesToSend) {
                    files.add(ApiClient.readFile(appContext, uri));
                }
                ApiClient.submitAssignment(serverUrl, assignmentId, pcName, studentName, files);
                mainHandler.post(() -> {
                    toast(getString(R.string.submit_sent));
                    loadAssignments();
                });
            } catch (Exception e) {
                final String message = messageOf(e);
                mainHandler.post(() -> toast(getString(R.string.submit_failed, message)));
            }
        });
    }

    // ===== Device =====

    private void requestScreenShare() {
        MediaProjectionManager manager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (manager == null) {
            toast(getString(R.string.unsupported_feature));
            return;
        }
        try {
            screenShareLauncher.launch(manager.createScreenCaptureIntent());
        } catch (Exception e) {
            toast(getString(R.string.screen_share_denied));
        }
    }

    private void stopScreenShare() {
        stopService(new Intent(this, ScreenCaptureService.class));
        updateShareUi();
    }

    private void updateShareUi() {
        if (shareStatusText == null) {
            return;
        }
        boolean active = ScreenCaptureService.isRunning();
        shareStatusText.setText(active ? R.string.screen_share_active : R.string.screen_share_inactive);
        startShareButton.setEnabled(!active);
        stopShareButton.setEnabled(active);
    }

    private void disconnectAndExit() {
        manualDisconnect = true;
        stopService(new Intent(this, ScreenCaptureService.class));
        StudentService.stop(this);
        connection.disconnect();
        finish();
    }

    // ===== Overlay, announcements, teacher share, exam =====

    private void updateOverlay() {
        if (frozen) {
            overlayTitle.setText(R.string.freeze_title);
            overlayMessage.setText(R.string.freeze_message);
            overlay.setVisibility(View.VISIBLE);
        } else if (inputLocked) {
            overlayTitle.setText(R.string.input_lock_message);
            overlayMessage.setText("");
            overlay.setVisibility(View.VISIBLE);
        } else {
            overlay.setVisibility(View.GONE);
        }
    }

    private void enqueueAnnouncement(JSONObject announcement) {
        if (announcement == null) {
            return;
        }
        String id = announcement.optString("id", "");
        if (id.isEmpty() || announcedIds.contains(id)) {
            return;
        }
        long expiresAt = announcement.optLong("expiresAt", 0);
        if (expiresAt > 0 && System.currentTimeMillis() > expiresAt) {
            return;
        }
        announcementQueue.add(announcement);
        if (announcementDialog == null || !announcementDialog.isShowing()) {
            showNextAnnouncement();
        }
    }

    private void showNextAnnouncement() {
        final JSONObject announcement = announcementQueue.poll();
        if (announcement == null) {
            return;
        }
        final String id = announcement.optString("id", "");
        announcedIds.add(id);
        String title = announcement.optString("title", "");
        if (title.trim().isEmpty()) {
            title = getString(R.string.announce_title_default);
        }
        String sender = announcement.optString("senderName", "");
        String message = announcement.optString("message", "");
        if (!sender.trim().isEmpty()) {
            message = sender + ": " + message;
        }
        announcementDialog = new AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(message)
                .setCancelable(false)
                .setPositiveButton(R.string.announce_ok, (dialog, which) -> connection.dismissAnnouncement(id))
                .create();
        announcementDialog.setOnDismissListener(dialog -> {
            announcementDialog = null;
            showNextAnnouncement();
        });
        announcementDialog.show();
    }

    private void showTeacherShareDialog() {
        if (teacherShareDialog == null) {
            LinearLayout container = new LinearLayout(this);
            container.setOrientation(LinearLayout.VERTICAL);
            container.setGravity(android.view.Gravity.CENTER);
            container.setPadding(dp(16), dp(8), dp(16), dp(8));
            teacherShareText = body(getString(R.string.teacher_share_waiting));
            container.addView(teacherShareText);
            teacherShareImage = new ImageView(this);
            teacherShareImage.setAdjustViewBounds(true);
            teacherShareImage.setScaleType(ImageView.ScaleType.FIT_CENTER);
            container.addView(teacherShareImage, new LinearLayout.LayoutParams(MATCH, WRAP));
            teacherShareDialog = new AlertDialog.Builder(this)
                    .setTitle(R.string.teacher_share_title)
                    .setView(container)
                    .setPositiveButton(R.string.announce_ok, null)
                    .create();
            teacherShareDialog.setOnDismissListener(dialog -> {
                teacherShareDialog = null;
                teacherShareImage = null;
                teacherShareText = null;
                lastTeacherFrameAt = 0;
            });
        }
        if (!teacherShareDialog.isShowing()) {
            teacherShareDialog.show();
        }
    }

    private void updateTeacherShareFrame(String frame) {
        if (!teacherShareActive || frame == null || frame.isEmpty()) {
            return;
        }
        showTeacherShareDialog();
        long now = SystemClock.uptimeMillis();
        if (now - lastTeacherFrameAt < 350) {
            return;
        }
        lastTeacherFrameAt = now;
        Bitmap bitmap = decodeDataUrl(frame);
        if (bitmap != null && teacherShareImage != null) {
            teacherShareImage.setImageBitmap(bitmap);
            if (teacherShareText != null) {
                teacherShareText.setVisibility(View.GONE);
            }
        }
    }

    private Bitmap decodeDataUrl(String dataUrl) {
        try {
            int comma = dataUrl.indexOf(',');
            String base64 = comma >= 0 ? dataUrl.substring(comma + 1) : dataUrl;
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        } catch (Exception e) {
            return null;
        }
    }

    private void updateExamBanner() {
        boolean show = examActive || examTimerPresent;
        examBanner.setVisibility(show ? View.VISIBLE : View.GONE);
        if (examTimerPresent) {
            examBanner.setText(getString(R.string.exam_timer_banner, Ui.formatDuration(examRemainingSeconds)));
        } else {
            examBanner.setText(R.string.exam_banner);
        }
    }

    private void handlePowerAction(JSONObject payload) {
        String action = payload == null ? "" : payload.optString("action", "");
        String commandId = payload == null || payload.isNull("commandId") ? null : payload.optString("commandId", null);
        connection.sendPowerAck(commandId, action, false, getString(R.string.power_ack_error));
        new AlertDialog.Builder(this)
                .setTitle(R.string.power_title)
                .setMessage(getString(R.string.power_message, action))
                .setPositiveButton(android.R.string.ok, null)
                .show();
    }

    private static String messageOf(Exception e) {
        String message = e.getMessage();
        return TextUtils.isEmpty(message) ? e.getClass().getSimpleName() : message;
    }

    // ===== StudentConnection.Listener =====

    @Override
    public void onConnectionChanged(boolean connected, String message) {
        if (manualDisconnect) {
            return;
        }
        statusText.setText(connected ? R.string.conn_connected : R.string.conn_lost);
        statusText.setTextColor(getColor(connected ? R.color.status_ok : R.color.status_warn));
        if (connected) {
            statusText.setText(getString(R.string.device_account, studentName, pcName));
        }
    }

    @Override
    public void onAnnouncements(List<JSONObject> announcements) {
        if (announcements != null) {
            for (JSONObject item : announcements) {
                enqueueAnnouncement(item);
            }
        }
    }

    @Override
    public void onAnnouncement(JSONObject announcement) {
        enqueueAnnouncement(announcement);
    }

    @Override
    public void onChatHistory(List<JSONObject> messages) {
        chatMessages.clear();
        if (messages != null) {
            chatMessages.addAll(messages);
        }
        rebuildChat();
    }

    @Override
    public void onChatMessage(JSONObject message) {
        if (message == null) {
            return;
        }
        String id = message.optString("id", "");
        for (JSONObject item : chatMessages) {
            if (!id.isEmpty() && id.equals(item.optString("id", ""))) {
                return;
            }
        }
        chatMessages.add(message);
        rebuildChat();
    }

    @Override
    public void onSharedFiles(List<JSONObject> files) {
        sharedFiles.clear();
        if (files != null) {
            sharedFiles.addAll(files);
        }
        renderSharedFiles();
    }

    @Override
    public void onAssignmentsChanged() {
        loadAssignments();
    }

    @Override
    public void onTeacherShareState(boolean active) {
        teacherShareActive = active;
        if (active) {
            showTeacherShareDialog();
        } else if (teacherShareDialog != null) {
            teacherShareDialog.dismiss();
        }
    }

    @Override
    public void onTeacherShareFrame(String frame) {
        updateTeacherShareFrame(frame);
    }

    @Override
    public void onFreezeChanged(boolean value) {
        frozen = value;
        updateOverlay();
    }

    @Override
    public void onInputLockChanged(boolean locked) {
        inputLocked = locked;
        updateOverlay();
    }

    @Override
    public void onPowerAction(JSONObject payload) {
        handlePowerAction(payload);
    }

    @Override
    public void onExamPolicy(JSONObject policy) {
        if (policy == null) {
            examActive = false;
            lastExamAckSig = null;
        } else {
            examActive = policy.optBoolean("active", true);
            String signature = policy.toString();
            if (!signature.equals(lastExamAckSig)) {
                lastExamAckSig = signature;
                connection.sendExamAck(policy);
            }
        }
        updateExamBanner();
    }

    @Override
    public void onExamTimer(JSONObject timer) {
        mainHandler.removeCallbacks(examTimerTick);
        if (timer == null || !timer.optBoolean("active", false)) {
            examTimerPresent = false;
            updateExamBanner();
            return;
        }
        examTimerPresent = true;
        examRemainingSeconds = Math.max(0, timer.optInt("remainingSeconds", 0));
        examTimerPaused = !"running".equals(timer.optString("status", "running"));
        examTimerEndElapsed = SystemClock.elapsedRealtime() + examRemainingSeconds * 1000L;
        updateExamBanner();
        mainHandler.post(examTimerTick);
    }

    @Override
    public void onCaptureProfile(String profile) {
        updateShareUi();
    }

    @Override
    public void onScreenRequested() {
        // Handled by ScreenCaptureService while capture is active.
    }
}
