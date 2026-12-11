import { Component, lazy, Suspense, useEffect, useRef } from "react";
import { Link, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { gsap, ScrollTrigger, useGSAP, MOTION_OK, startSmoothScroll, scrollToTop } from "./lib/motion";
import Navbar from "./components/Navbar";
import Footer from "./components/Footer";
import Home from "./pages/Home";
const Search = lazy(() => import("./pages/Search"));
const Offers = lazy(() => import("./pages/Offers"));
const Login = lazy(() => import("./pages/Login"));
const EmiPage = lazy(() => import("./pages/EmiPage"));
const CreditScore = lazy(() => import("./pages/CreditScore"));
const Support = lazy(() => import("./pages/Support"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const Lenders = lazy(() => import("./pages/Lenders"));
const LenderDetail = lazy(() => import("./pages/LenderDetail"));

/** Generic scroll reveals for a page: [data-reveal] fades up, [data-stagger] cascades its children. */
function Reveals({ children }) {
  const scope = useRef(null);
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add(MOTION_OK, () => {
        gsap.utils.toArray("[data-reveal]").forEach((el) => {
          gsap.from(el, { y: 36, autoAlpha: 0, duration: 1, ease: "expo.out", scrollTrigger: { trigger: el, start: "top 90%", once: true } });
        });
        gsap.utils.toArray("[data-stagger]").forEach((group) => {
          gsap.from(group.children, {
            y: 40, autoAlpha: 0, scale: 0.97, duration: 0.9, ease: "expo.out", stagger: 0.06,
            scrollTrigger: { trigger: group, start: "top 88%", once: true },
          });
        });
      });
      return () => mm.revert();
    },
    { scope }
  );
  // When content changes height (help search, filters, accordions) the sections below move: re-measure,
  // or a reveal positioned for the old layout may never fire and its section stays invisible.
  useEffect(() => {
    let timer;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => ScrollTrigger.refresh(), 150);
    });
    ro.observe(scope.current);
    return () => { clearTimeout(timer); ro.disconnect(); };
  }, []);
  return <div ref={scope}>{children}</div>;
}

function NotFound() {
  return (
    <section className="container-x grid min-h-[60dvh] place-content-center py-16 text-center">
      <p className="eyebrow mx-auto">404</p>
      <h1 className="mt-4 text-4xl font-extrabold">Page not found</h1>
      <p className="mt-3 text-muted">The link may be old or mistyped.</p>
      <div className="mt-6 flex justify-center gap-3">
        <Link to="/" className="btn-ghost border-line">Go home</Link>
        <Link to="/search" className="btn-primary">Search loans</Link>
      </div>
    </section>
  );
}

const RELOADED_AT = "avodah.chunkReload";
const CHUNK_FAILED = /dynamically imported module|Importing a module script failed/i;

/** A crashed page, or one whose code can't load, shows this instead of leaving the whole site blank (F5). */
class PageError extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error) {
    // After a redeploy the old page files are gone: reload once for the new ones (the timestamp stops a reload loop).
    if (!CHUNK_FAILED.test(error?.message ?? "")) return;
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT)) < 30_000) return;
      sessionStorage.setItem(RELOADED_AT, String(Date.now()));
      location.reload();
    } catch { /* storage unavailable: leave the error screen */ }
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section role="alert" className="container-x grid min-h-[60dvh] place-content-center py-16 text-center">
        <h1 className="text-4xl font-extrabold">Something went wrong</h1>
        <p className="mt-3 text-muted">This page couldn't be shown. Reloading usually fixes it.</p>
        <div className="mt-6 flex justify-center gap-3">
          <a href="/" className="btn-ghost border-line">Go home</a>
          <button type="button" className="btn-primary" onClick={() => location.reload()}>Reload</button>
        </div>
      </section>
    );
  }
}

function Layout() {
  const { pathname } = useLocation();

  useEffect(() => {
    scrollToTop();
    const id = requestAnimationFrame(() => ScrollTrigger.refresh());
    return () => cancelAnimationFrame(id);
  }, [pathname]);

  return (
    <>
      <Navbar />
      {/* overflow-x-clip: sections that slide in from the side must not make phones scroll sideways (clip, unlike hidden, keeps sticky bars working) */}
      <main id="main" className="overflow-x-clip">
        <Suspense fallback={<div className="min-h-dvh" />}>
          <PageError key={pathname}>
            <Reveals>
              <Outlet />
            </Reveals>
          </PageError>
        </Suspense>
      </main>
      <Footer />
    </>
  );
}

export default function App() {
  useEffect(() => {
    const stop = startSmoothScroll();
    document.fonts?.ready.then(() => ScrollTrigger.refresh());
    return stop;
  }, []);

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="search" element={<Search />} />
        <Route path="offers" element={<Offers />} />
        <Route path="login" element={<Login />} />
        <Route path="emi-calculator" element={<EmiPage />} />
        <Route path="credit-score" element={<CreditScore />} />
        <Route path="support" element={<Support />} />
        <Route path="dashboard" element={<Dashboard />} />
        <Route path="lenders" element={<Lenders />} />
        <Route path="lenders/:id" element={<LenderDetail />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
