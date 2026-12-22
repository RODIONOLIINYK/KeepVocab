package com.keepvocab.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

@CapacitorPlugin(name = "BackupFile")
public class BackupFilePlugin extends Plugin {
    private static final int ACCESS = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
    private static final int LIMIT = 32 * 1024 * 1024;

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences("keepvocab.backup", 0);
    }

    @PluginMethod
    public void operate(PluginCall call) {
        String action = call.getString("action", "");
        if (action.equals("create") || action.equals("open")) {
            boolean create = action.equals("create");
            Intent intent = new Intent(create ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .addFlags(ACCESS | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
                .setType(create ? "application/json" : "*/*");
            if (create) intent.putExtra(Intent.EXTRA_TITLE, "KeepVocab.json");
            startActivityForResult(call, intent, "selected");
            return;
        }
        getBridge().execute(() -> {
            try {
                String uri = preferences().getString("document", null);
                if (action.equals("disconnect")) {
                    preferences().edit().remove("document").apply();
                    if (uri != null) release(Uri.parse(uri));
                    call.resolve();
                    return;
                }
                if (uri == null) throw new IOException("Choose the backup file again.");
                Uri file = Uri.parse(uri);
                JSObject result = new JSObject();
                byte[] data = read(file);
                String version = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(data), Base64.NO_WRAP);
                if (action.equals("read")) {
                    if (!version.equals(call.getString("version"))) result.put("text", new String(data, StandardCharsets.UTF_8));
                    result.put("version", version);
                } else if (action.equals("write")) {
                    if (!version.equals(call.getString("version"))) result.put("conflict", true);
                    else result.put("version", write(file, call.getString("text", "")));
                } else throw new IOException("Unknown backup request.");
                call.resolve(result);
            } catch (Exception error) { call.reject("Cannot sync the backup file. Check Drive access and available space.", error); }
        });
    }

    @ActivityCallback
    private void selected(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject response = new JSObject();
            response.put("cancelled", true);
            call.resolve(response);
            return;
        }
        Uri file = data.getData();
        getBridge().execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            try {
                if (!"content".equals(file.getScheme())) throw new IOException("Unsupported file location.");
                resolver.takePersistableUriPermission(file, ACCESS);
                if ("create".equals(call.getString("action"))) write(file, call.getString("text", ""));
                String name = "KeepVocab.json";
                try (Cursor c = resolver.query(file, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                    if (c != null && c.moveToFirst()) name = c.getString(0);
                }
                preferences().edit().putString("document", file.toString()).apply();
                JSObject response = new JSObject();
                response.put("name", name);
                call.resolve(response);
            } catch (Exception error) {
                release(file);
                call.reject("Choose a writable file in Google Drive or on this device.", error);
            }
        });
    }

    private void release(Uri file) {
        try { getContext().getContentResolver().releasePersistableUriPermission(file, ACCESS); }
        catch (SecurityException ignored) { /* The provider already removed access. */ }
    }

    private byte[] read(Uri file) throws Exception {
        try (InputStream in = getContext().getContentResolver().openInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in == null) throw new IOException("File unavailable.");
            byte[] buffer = new byte[16384];
            int length;
            while ((length = in.read(buffer)) != -1) {
                if (out.size() + length > LIMIT) throw new IOException("Backup exceeds 32 MB.");
                out.write(buffer, 0, length);
            }
            return out.toByteArray();
        }
    }

    private String write(Uri file, String text) throws Exception {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > LIMIT || !text.startsWith("{\"format\":\"KeepVocab/1\",")) throw new IOException("Invalid backup.");
        try (OutputStream out = getContext().getContentResolver().openOutputStream(file, "wt")) {
            if (out == null) throw new IOException("File unavailable.");
            out.write(bytes);
        }
        return Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(bytes), Base64.NO_WRAP);
    }
}
