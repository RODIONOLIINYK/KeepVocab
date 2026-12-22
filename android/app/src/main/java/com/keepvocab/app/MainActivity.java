package com.keepvocab.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(DriveAuthPlugin.class);
        registerPlugin(BackupFilePlugin.class);
        registerPlugin(NativeSpeechPlugin.class);
        registerPlugin(ReminderSettingsPlugin.class);
        registerPlugin(ModelStoragePlugin.class);
        super.onCreate(savedInstanceState);
        KeepVocabReminderReceiver.ensureReminderChannel(this);
    }
}
