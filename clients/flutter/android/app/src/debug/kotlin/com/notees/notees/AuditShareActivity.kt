package com.notees.notees

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import androidx.core.content.FileProvider
import java.io.File

class AuditShareActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val paths = intent.getStringArrayListExtra("com.notees.notees.extra.PATHS").orEmpty()
        if (paths.isNotEmpty()) {
            val authority = "$packageName.audit.fileprovider"
            val uris = ArrayList(paths.map { path ->
                FileProvider.getUriForFile(this, authority, File(path))
            })
            uris.forEach { uri ->
                grantUriPermission(packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(
                Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                    type = "image/*"
                    putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
                    clipData = android.content.ClipData.newRawUri("", uris.first()).apply {
                        uris.drop(1).forEach { addItem(android.content.ClipData.Item(it)) }
                    }
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    component = ComponentName(this@AuditShareActivity, MainActivity::class.java)
                },
            )
        }
        finish()
    }
}
