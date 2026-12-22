// SPDX-License-Identifier: Apache-2.0
#pragma once

// Only the timeline is custom drawn. Standard text controls expose the
// current operation and its explanation to Windows accessibility tools.
struct View {
    static constexpr UINT stageMessage = WM_APP + 1;
    static constexpr UINT stopMessage = WM_APP + 2;
    static constexpr DWORD style = WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN;
    static constexpr int width = 460, height = 192;
    static constexpr int steps = 4;
    enum Phase {
        Prepare,
        Elevate,
        Install,
        Verify,
        Restart,
        Count
    };
    wchar_t caption[128], titles[Count][96], hints[3][160], labels[steps][32];
    HWND hwnd, title, hint, names[steps];
    HFONT heading, body, label;
    HBRUSH background;
    UINT dpi;
    Phase phase = Prepare;
    bool contrast, dark;
    COLORREF primary, secondary, accent, track, surface, selected;

    int px(int value) const { return MulDiv(value, dpi, 96); }
    int current() const { return phase == Prepare ? 0 : phase - 1; }
    static constexpr int center(int i) { return width * (2 * i + 1) / (2 * steps); }

    HWND create(HINSTANCE instance, LPCWSTR className) {
        RECT work;
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
        dpi = GetDpiForSystem();
        RECT frame{0, 0, px(width), px(height)};
        AdjustWindowRectExForDpi(&frame, style, FALSE, 0, dpi);
        int w = frame.right - frame.left, h = frame.bottom - frame.top;
        return CreateWindowExW(0, className, caption, style, (work.left + work.right - w) / 2,
                               (work.top + work.bottom - h) / 2, w, h, nullptr, nullptr, instance, this);
    }

    void theme() {
        HIGHCONTRASTW hc{};
        hc.cbSize = sizeof(hc);
        SystemParametersInfoW(SPI_GETHIGHCONTRAST, hc.cbSize, &hc, 0);
        contrast = (hc.dwFlags & HCF_HIGHCONTRASTON) != 0;
        DWORD light = 1, size = sizeof(light);
        const LSTATUS result = RegGetValueW(
            HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &size);
        dark = !contrast && result == ERROR_SUCCESS && light == 0;
        BOOL darkCaption = dark;
        DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &darkCaption, sizeof(darkCaption));
        surface = contrast ? GetSysColor(COLOR_WINDOW) : dark ? RGB(27, 32, 43) : RGB(255, 255, 255);
        primary = contrast ? GetSysColor(COLOR_WINDOWTEXT) : dark ? RGB(241, 244, 253) : RGB(23, 36, 62);
        secondary = contrast ? primary : dark ? RGB(182, 194, 216) : RGB(83, 99, 126);
        accent = contrast ? GetSysColor(COLOR_HIGHLIGHT) : dark ? RGB(137, 177, 255) : RGB(49, 101, 214);
        selected = contrast ? GetSysColor(COLOR_HIGHLIGHTTEXT) : surface;
        track = contrast ? primary : dark ? RGB(75, 88, 114) : RGB(214, 224, 241);
        if (background)
            DeleteObject(background);
        background = CreateSolidBrush(surface);
        BOOL animate = TRUE;
        SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animate, 0);
        KillTimer(hwnd, 1);
        if (animate && !contrast)
            SetTimer(hwnd, 1, 40, nullptr);
        RedrawWindow(hwnd, nullptr, nullptr, RDW_INVALIDATE | RDW_ALLCHILDREN);
    }

    HFONT font(int size, int weight) const {
        return CreateFontW(-px(size), 0, 0, 0, weight, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS,
                           CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH,
                           titles[Prepare][0] >= 0x4e00 ? L"Microsoft YaHei UI" : L"Segoe UI");
    }

    void layout() {
        auto place = [&](HWND text, HFONT face, int x, int y, int w, int h) {
            SendMessageW(text, WM_SETFONT, reinterpret_cast<WPARAM>(face), FALSE);
            MoveWindow(text, px(x), px(y), px(w), px(h), TRUE);
        };
        HFONT oldHeading = heading, oldBody = body, oldLabel = label;
        heading = font(21, FW_SEMIBOLD);
        body = font(14, FW_NORMAL);
        label = font(13, FW_MEDIUM);
        place(title, heading, 26, 22, 310, 32);
        place(hint, body, 27, 59, width - 54, 45);
        for (int i = 0; i < steps; ++i)
            place(names[i], label, center(i) - 54, 147, 108, 28);
        if (oldHeading) {
            DeleteObject(oldHeading);
            DeleteObject(oldBody);
            DeleteObject(oldLabel);
        }
    }

    void update(Phase next) {
        phase = next;
        SetWindowTextW(title, titles[phase]);
        SetWindowTextW(hint, hints[phase == Elevate ? 1 : phase == Restart ? 2 : 0]);
        RedrawWindow(hwnd, nullptr, nullptr, RDW_INVALIDATE | RDW_ALLCHILDREN);
        NotifyWinEvent(EVENT_OBJECT_NAMECHANGE, title, OBJID_CLIENT, CHILDID_SELF);
    }

    void paint() const {
        using namespace Gdiplus;
        PAINTSTRUCT ps;
        HDC dc = BeginPaint(hwnd, &ps);
        HDC target = nullptr;
        HPAINTBUFFER buffer = BeginBufferedPaint(dc, &ps.rcPaint, BPBF_TOPDOWNDIB, nullptr, &target);
        if (!buffer)
            target = dc;
        FillRect(target, &ps.rcPaint, background);
        {
            Graphics g(target);
            g.SetSmoothingMode(SmoothingModeAntiAlias);
            g.ScaleTransform(dpi / 96.f, dpi / 96.f);
            Color blue, muted, check;
            blue.SetFromCOLORREF(accent);
            muted.SetFromCOLORREF(track);
            check.SetFromCOLORREF(selected);
            if (!contrast && ps.rcPaint.top < px(58)) {
                Pen wave(Color(58, blue.GetR(), blue.GetG(), blue.GetB()), 0.8f);
                for (int i = 0; i < 12; ++i) {
                    g.DrawBezier(&wave, 330, -4, 378, 25 + i * 4, 424, 65 - i * 5, width + 6, 9 + i);
                }
            }
            Pen done(blue, 2.f), pending(muted, 2.f), tick(check, 2.f), arc(blue, 2.8f);
            arc.SetStartCap(LineCapRound);
            arc.SetEndCap(LineCapRound);
            SolidBrush solid(blue), mutedDot(muted);
            const int y = 122;
            for (int i = 0; i < steps; ++i) {
                const int x = center(i);
                if (i)
                    g.DrawLine(i <= current() ? &done : &pending, center(i - 1) + 17, y, x - 17, y);
                if (i < current()) {
                    g.FillEllipse(&solid, x - 10, y - 10, 20, 20);
                    g.DrawLine(&tick, x - 5, y, x - 1, y + 4);
                    g.DrawLine(&tick, x - 1, y + 4, x + 5, y - 4);
                } else if (i == current()) {
                    g.DrawEllipse(&pending, x - 10, y - 10, 20, 20);
                    g.DrawArc(&arc, x - 10, y - 10, 20, 20, static_cast<REAL>(GetTickCount64() % 1440) / 4,
                              230.f);
                    g.FillEllipse(&solid, x - 4, y - 4, 8, 8);
                } else {
                    g.FillEllipse(&mutedDot, x - 5, y - 5, 10, 10);
                }
            }
        }
        if (buffer)
            EndBufferedPaint(buffer, TRUE);
        EndPaint(hwnd, &ps);
    }

    static LRESULT CALLBACK procedure(HWND win, UINT msg, WPARAM w, LPARAM l) {
        auto *self = reinterpret_cast<View *>(GetWindowLongPtrW(win, GWLP_USERDATA));
        if (msg == WM_CREATE) {
            self = static_cast<View *>(reinterpret_cast<CREATESTRUCTW *>(l)->lpCreateParams);
            SetWindowLongPtrW(win, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
            self->hwnd = win;
        }
        return self ? self->message(msg, w, l) : DefWindowProcW(win, msg, w, l);
    }

    LRESULT message(UINT msg, WPARAM w, LPARAM l) {
        switch (msg) {
        case WM_CREATE: {
            auto text = [&](LPCWSTR value, DWORD alignment) {
                return CreateWindowExW(0, L"STATIC", value, WS_CHILD | WS_VISIBLE | SS_NOPREFIX | alignment, 0,
                                       0, 0, 0, hwnd, nullptr, nullptr, nullptr);
            };
            title = text(titles[Prepare], SS_LEFT);
            hint = text(hints[0], SS_LEFT);
            for (int i = 0; i < steps; ++i)
                names[i] = text(labels[i], SS_CENTER);
            dpi = GetDpiForWindow(hwnd);
            theme();
            layout();
            return 0;
        }
        case WM_DPICHANGED: {
            const RECT *box = reinterpret_cast<RECT *>(l);
            dpi = HIWORD(w);
            SetWindowPos(hwnd, nullptr, box->left, box->top, box->right - box->left, box->bottom - box->top,
                         SWP_NOACTIVATE | SWP_NOZORDER);
            layout();
            return 0;
        }
        case WM_SETTINGCHANGE:
            theme();
            return 0;
        case WM_CTLCOLORSTATIC: {
            HDC dc = reinterpret_cast<HDC>(w);
            HWND control = reinterpret_cast<HWND>(l);
            SetBkColor(dc, surface);
            SetTextColor(dc, control == title ? primary : control == names[current()] ? accent : secondary);
            return reinterpret_cast<LRESULT>(background);
        }
        case stageMessage:
            if (w < Count && w != static_cast<WPARAM>(phase))
                update(static_cast<Phase>(w));
            return 0;
        case WM_TIMER:
            if (!IsIconic(hwnd)) {
                const int x = center(current());
                RECT region{px(x - 14), px(108), px(x + 14), px(136)};
                InvalidateRect(hwnd, &region, FALSE);
            }
            return 0;
        case WM_PAINT:
            paint();
            return 0;
        case WM_CLOSE:
            // Closing a progress window cannot safely cancel file replacement.
            return 0;
        case stopMessage:
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            DeleteObject(heading);
            DeleteObject(body);
            DeleteObject(label);
            DeleteObject(background);
            PostQuitMessage(0);
            return 0;
        }
        return DefWindowProcW(hwnd, msg, w, l);
    }
};
