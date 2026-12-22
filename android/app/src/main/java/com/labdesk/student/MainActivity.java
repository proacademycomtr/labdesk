package com.labdesk.student;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.View;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.textfield.TextInputEditText;

public class MainActivity extends AppCompatActivity implements StudentConnection.Listener {
    private static final int REQUEST_NOTIFICATIONS = 51;

    private TextInputEditText serverInput;
    private TextInputEditText studentNameInput;
    private TextInputEditText pcNameInput;
    private MaterialButton connectButton;
    private TextView statusText;
    private Prefs prefs;
    private boolean connecting = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        prefs = new Prefs(this);
        serverInput = findViewById(R.id.serverInput);
        studentNameInput = findViewById(R.id.studentNameInput);
        pcNameInput = findViewById(R.id.pcNameInput);
        connectButton = findViewById(R.id.connectButton);
        statusText = findViewById(R.id.statusText);

        serverInput.setText(prefs.getServerUrl());
        studentNameInput.setText(prefs.getStudentName());
        String savedPcName = prefs.getPcName();
        pcNameInput.setText(TextUtils.isEmpty(savedPcName) ? Build.MODEL : savedPcName);

        connectButton.setOnClickListener(v -> attemptConnect());
    }

    @Override
    protected void onStart() {
        super.onStart();
        StudentConnection.getInstance().addListener(this);
    }

    @Override
    protected void onStop() {
        super.onStop();
        StudentConnection.getInstance().removeListener(this);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!connecting && !StudentConnection.getInstance().isConnected()) {
            connectButton.setEnabled(true);
            connectButton.setText(R.string.btn_connect);
            statusText.setText(R.string.status_disconnected);
        }
    }

    private void attemptConnect() {
        String rawUrl = textOf(serverInput);
        String name = textOf(studentNameInput);
        String pc = textOf(pcNameInput);

        if (rawUrl.isEmpty()) {
            statusText.setText(R.string.error_server_required);
            return;
        }
        if (name.isEmpty()) {
            statusText.setText(R.string.error_name_required);
            return;
        }
        if (pc.isEmpty()) {
            statusText.setText(R.string.error_pc_required);
            return;
        }

        String url = StudentConnection.normalizeUrl(rawUrl);
        prefs.setServerUrl(url);
        prefs.setStudentName(name);
        prefs.setPcName(pc);

        connecting = true;
        connectButton.setEnabled(false);
        connectButton.setText(R.string.btn_connecting);
        statusText.setText(R.string.status_connecting);

        StudentConnection.getInstance().connect(this, url, name, pc);
    }

    private String textOf(TextInputEditText input) {
        return input.getText() == null ? "" : input.getText().toString().trim();
    }

    @Override
    public void onConnectionChanged(boolean connected, String message) {
        if (connected) {
            if (!connecting) {
                return;
            }
            connecting = false;
            requestNotificationPermissionIfNeeded();
            StudentService.start(this);
            startActivity(new Intent(this, DashboardActivity.class));
            finish();
            return;
        }

        if (connecting) {
            connecting = false;
            StudentConnection.getInstance().disconnect();
            connectButton.setEnabled(true);
            connectButton.setText(R.string.btn_connect);
            statusText.setText(R.string.error_connection);
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        // The connection works even when the notification permission is denied.
    }
}
