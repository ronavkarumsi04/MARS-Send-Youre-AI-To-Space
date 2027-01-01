//! Native window entry point (eframe + glow, X11).
//!
//! The window is drawn without OS decorations: MARS paints its own title bar
//! (traffic-light controls on the left, drag region, update pill) and resize
//! edges on all eight sides.

use egui::ViewportCommand;
use mars_desktop::app::MarsApp;

struct MarsGui {
    app: MarsApp,
}

impl eframe::App for MarsGui {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let now = ctx.input(|i| i.time);
        self.app.tick(now);
        if self.app.restart_requested {
            self.app.restart_requested = false;
            // The update engine already wrote the new bundle; the real
            // relaunch spawns the new binary here. In this preview we close
            // the window so the next launch picks up the new version.
            ctx.send_viewport_cmd(ViewportCommand::Close);
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.app.draw_all(&ctx, ui);
    }
}

fn main() -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default().with_title("MARS").with_app_id("mars-desktop").with_decorations(false).with_inner_size([1440.0, 900.0]).with_min_inner_size([960.0, 640.0]),
        ..Default::default()
    };
    eframe::run_native("MARS", options, Box::new(|cc| {
        let system_dark = cc.egui_ctx.system_theme().map(|t| t == egui::Theme::Dark).unwrap_or(false);
        Ok(Box::new(MarsGui { app: MarsApp::new(system_dark) }))
    }))
}
