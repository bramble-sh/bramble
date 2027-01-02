package app.bramble.mobile

import android.app.Application
import android.content.Intent
import android.content.pm.ActivityInfo
import android.view.autofill.AutofillManager
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

/** No screen of Bramble's own is sent to the phone's autofill service (OwnScreens). */
@RunWith(AndroidJUnit4::class)
class OwnScreensInstrumentedTest {

    @Test
    fun theApp() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity {
                assertNull(it.bridge.webView.context.getSystemService(AutofillManager::class.java))
            }
        }
    }

    /** Attached but not launched: the sheet runs in another process, which a test can't look into. */
    @Test
    fun theUnlockSheet() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        instrumentation.runOnMainSync {
            val screen = AutofillUnlockActivity::class.java
            val sheet = instrumentation.newActivity(
                screen, context, null, context.applicationContext as Application, Intent(context, screen),
                ActivityInfo(), "", null, null, null,
            )
            assertNull(sheet.getSystemService(AutofillManager::class.java))
        }
    }
}
