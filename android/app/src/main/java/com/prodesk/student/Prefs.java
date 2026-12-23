package com.prodesk.student;

import android.content.Context;
import android.content.SharedPreferences;

public final class Prefs {
    private static final String NAME = "prodesk_student";

    private final SharedPreferences prefs;

    public Prefs(Context context) {
        prefs = context.getApplicationContext().getSharedPreferences(NAME, Context.MODE_PRIVATE);
    }

    public String getServerUrl() {
        return prefs.getString("serverUrl", "");
    }

    public void setServerUrl(String value) {
        prefs.edit().putString("serverUrl", value).apply();
    }

    public String getStudentName() {
        return prefs.getString("studentName", "");
    }

    public void setStudentName(String value) {
        prefs.edit().putString("studentName", value).apply();
    }

    public String getPcName() {
        return prefs.getString("pcName", "");
    }

    public void setPcName(String value) {
        prefs.edit().putString("pcName", value).apply();
    }
}
