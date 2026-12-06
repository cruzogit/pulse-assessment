package com.pulse.app

import com.pulse.app.data.ApiClient
import com.pulse.app.data.ApiException
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

class FormatTest {
    @Test
    fun formatsElapsedAsMinutesAndSeconds() {
        assertEquals("00:00", formatElapsed(0))
        assertEquals("01:01", formatElapsed(61))
        assertEquals("10:05", formatElapsed(605))
        assertEquals("00:00", formatElapsed(-3))
    }

    @Test
    fun explainsWhyACallEnded() {
        assertEquals("You hung up", endReasonText("user_ended"))
        assertEquals("Call ended: balance reached zero", endReasonText("balance_exhausted"))
    }
}

/** The client must display the server's numbers and must not invent its own. */
class ApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var api: ApiClient

    @Before
    fun setUp() {
        server = MockWebServer().also { it.start() }
        api = ApiClient(server.url("/").toString()).also { it.token = "tkn" }
    }

    @After
    fun tearDown() = server.shutdown()

    @Test
    fun parsesTheServersCallViewAndSendsTheBearerToken() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(201).setBody(
                """{"id":7,"listener_id":2,"status":"active","end_reason":null,"started_at":1,"ended_at":null,
                    "elapsed_seconds":0,"billed_minutes":1,"charged_total":1,"balance":4,
                    "paid_until":60001,"paid_seconds_remaining":60,"server_time":1}""",
            ),
        )
        val call = api.startCall(2)
        assertEquals(7L, call.id)
        assertEquals(4L, call.balance)
        assertEquals(1L, call.chargedTotal)
        assertTrue(call.isActive)

        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/calls", req.path)
        assertEquals("Bearer tkn", req.getHeader("Authorization"))
        assertEquals("""{"listener_id":2}""", req.body.readUtf8())
    }

    @Test
    fun anEndedCallIsNotActive() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"id":7,"listener_id":2,"status":"ended","end_reason":"balance_exhausted",
                    "elapsed_seconds":120,"billed_minutes":2,"charged_total":2,"balance":0,
                    "paid_seconds_remaining":0}""",
            ),
        )
        val call = api.getCall(7)
        assertFalse(call.isActive)
        assertEquals("balance_exhausted", call.endReason)
        assertEquals(0L, call.balance)
    }

    @Test
    fun surfacesServerErrorsWithTheirMessage() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(402)
                .setBody("""{"error":"insufficient_balance","message":"Top up your wallet to start a call"}"""),
        )
        try {
            api.startCall(2)
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals(402, e.status)
            assertEquals("insufficient_balance", e.code)
            assertEquals("Top up your wallet to start a call", e.message)
        }
    }

    @Test
    fun reportsAnUnreachableServerClearly() = runTest {
        val dead = ApiClient("http://127.0.0.1:1")
        try {
            dead.wallet()
            fail("expected ApiException")
        } catch (e: ApiException) {
            assertEquals("network", e.code)
        }
    }
}
