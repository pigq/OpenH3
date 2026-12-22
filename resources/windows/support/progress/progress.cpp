// SPDX-License-Identifier: Apache-2.0
// The outer, unelevated installer owns this window. Its worker keeps painting
// while the installer waits for UAC, replaces files or verifies the package.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <condition_variable>
#include <mutex>
#include <objidl.h>
#include <gdiplus.h>
#include <dwmapi.h>
#include <uxtheme.h>
#include <strsafe.h>
#include "window.h"

namespace {
// The Unicode NSIS plug-in stack is a linked list of GlobalAlloc strings.
// Copy the fixed set of localized labels before leaving the NSIS thread.
struct Argument {
    Argument *next;
    wchar_t text[1];
};

template <size_t N> void take(Argument **stack, wchar_t (&value)[N]) {
    Argument *item = *stack;
    StringCchCopyW(value, N, item->text);
    *stack = item->next;
    GlobalFree(item);
}

View view;
HANDLE worker;
// Waiting for a slow graphics stack must never stall an installation.
std::mutex startup;
std::condition_variable created;
bool started, abandoned;
HWND window;

DWORD WINAPI show(void *module) {
    HINSTANCE instance = static_cast<HINSTANCE>(module);
    HWND dialog = nullptr;
    SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    Gdiplus::GdiplusStartupInput input;
    ULONG_PTR token = 0;
    if (Gdiplus::GdiplusStartup(&token, &input, nullptr) == Gdiplus::Ok) {
        BufferedPaintInit();
        WNDCLASSW wc{};
        wc.lpszClassName = L"OpenH3UpdateProgress";
        wc.hInstance = instance;
        wc.lpfnWndProc = View::procedure;
        wc.style = CS_NOCLOSE;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        // Use the icon already embedded by electron-builder in the installer.
        wc.hIcon = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(103));
        if (RegisterClassW(&wc)) {
            dialog = view.create(instance, wc.lpszClassName);
        }
    }
    {
        std::lock_guard lock(startup);
        window = abandoned ? nullptr : dialog;
        started = true;
        created.notify_one();
    }
    if (window) {
        ShowWindow(window, SW_SHOWNOACTIVATE);
        MSG msg;
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    } else if (dialog) {
        DestroyWindow(dialog);
    }
    if (token) {
        UnregisterClassW(L"OpenH3UpdateProgress", instance);
        BufferedPaintUnInit();
        Gdiplus::GdiplusShutdown(token);
    }
    FreeLibraryAndExitThread(instance, 0);
}

bool startWindow() {
    // Hold a module reference through the UI thread's last instruction even
    // when the user is dragging the window as the installer exits.
    HMODULE module;
    if (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, reinterpret_cast<LPCWSTR>(&view), &module)) {
        worker = CreateThread(nullptr, 0, show, module, 0, nullptr);
        if (!worker)
            FreeLibrary(module);
    }
    if (!worker)
        return false;
    std::unique_lock lock(startup);
    if (!created.wait_for(lock, std::chrono::seconds(2), [] { return started; }))
        abandoned = true;
    if (!window) {
        CloseHandle(worker);
        worker = nullptr;
    }
    return window != nullptr;
}
} // namespace

extern "C" __declspec(dllexport) void __cdecl Start(HWND, int, wchar_t *, Argument **stack, void *) {
    take(stack, view.caption);
    for (auto &line : view.titles)
        take(stack, line);
    for (auto &line : view.hints)
        take(stack, line);
    for (auto &label : view.labels)
        take(stack, label);
    // The last argument is a return slot. NSIS pops it after the call.
    (*stack)->text[0] = startWindow() ? L'1' : L'0';
}

extern "C" __declspec(dllexport) void __cdecl Stage(HWND, int, wchar_t *, Argument **stack, void *) {
    wchar_t index[2];
    take(stack, index);
    PostMessageW(window, View::stageMessage, index[0] - L'0', 0);
}

extern "C" __declspec(dllexport) void __cdecl Stop(HWND, int, wchar_t *, Argument **, void *) {
    if (!worker)
        return;
    PostMessageW(window, View::stopMessage, 0, 0);
    WaitForSingleObject(worker, 1000);
    CloseHandle(worker);
}
