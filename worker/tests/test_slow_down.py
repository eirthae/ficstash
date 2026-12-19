"""AO3 saying "slow down" ends searching for the run.

Since its 2026 outage AO3 rations searches. A nightly retried each "We are
being rate-limited" 10/25/60s later and then moved on to the next group to do
it again; and because groups went stalest-first, the same heavy groups failed
first every night and tripped the breaker before the rest got a turn.
"""

import unittest
from unittest import mock

import main
from ficstash_worker.sources.ao3 import AO3Unavailable, RateLimitError


class AO3StyleHTTPError(Exception):
    """Stands in for ao3-api's own HTTPError, which is how the slow-down arrives."""


class SlowDownTests(unittest.TestCase):
    def test_what_counts_as_a_slow_down(self):
        self.assertTrue(main._is_slow_down(AO3StyleHTTPError(
            "We are being rate-limited. Try again in a while or reduce the number of requests")))
        self.assertTrue(main._is_slow_down(RateLimitError("429")))
        # An error page under load is not a slow-down: a wait can fix it.
        self.assertFalse(main._is_slow_down(AO3Unavailable("AO3 served an error page")))
        self.assertFalse(main._is_slow_down(ConnectionError("reset")))

    def setUp(self):
        main._AO3_HALT["why"] = ""

    def tearDown(self):
        main._AO3_HALT["why"] = ""

    def test_a_slow_down_is_never_retried_and_halts_ao3_for_the_run(self):
        for exc in (AO3StyleHTTPError("We are being rate-limited. Try again in a while"), RateLimitError("429")):
            main._AO3_HALT["why"] = ""
            calls = []

            def fn(exc=exc):
                calls.append(1)
                raise exc

            with mock.patch.object(main.time, "sleep") as slept:
                with self.assertRaises(type(exc)):
                    main._with_backoff(fn, what="refresh metadata 1", broad=True)
            self.assertEqual(len(calls), 1, exc)
            slept.assert_not_called()
            self.assertTrue(main._ao3_halted(), exc)

    def test_an_error_page_is_still_retried_during_discovery(self):
        calls = []

        def fn():
            calls.append(1)
            if len(calls) < 2:
                raise AO3Unavailable("AO3 served an error page")
            return "ok"

        with mock.patch.object(main.time, "sleep"):
            self.assertEqual(main._with_backoff(fn, what="t", broad=True), "ok")
        self.assertFalse(main._ao3_halted(), "an error page is not a slow-down")


if __name__ == "__main__":
    unittest.main()
