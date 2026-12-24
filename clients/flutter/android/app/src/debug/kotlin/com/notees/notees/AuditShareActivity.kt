package com.notees.notees

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle

class AuditShareActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val paths = intent.getStringArrayListExtra("com.notees.notees.extra.PATHS").orEmpty()
        if (paths.isNotEmpty()) {
            val uris = ArrayList(paths.map(Uri::parse))
            startActivity(
                Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                    type = "image/*"
                    putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
                    component = ComponentName(this@AuditShareActivity, MainActivity::class.java)
                },
            )
        }
        finish()
    }
}
