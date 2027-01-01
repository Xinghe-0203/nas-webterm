"""Bounded host-side waits for real browser state in CSP-protected fixtures."""
import time


def wait_for_js(page, expression, *, timeout=10, message):
    # Playwright's wait_for_function polls globalThis.eval in the page's world.
    # A production CSP that denies unsafe-eval correctly rejects that operation.
    # Query the real state once per host-side iteration with direct evaluate;
    # do not relax CSP, ignore browser errors, or change the application's state.
    deadline = time.monotonic() + timeout
    while True:
        if page.evaluate(expression):
            return
        if time.monotonic() >= deadline:
            raise AssertionError(message)
        time.sleep(0.05)
