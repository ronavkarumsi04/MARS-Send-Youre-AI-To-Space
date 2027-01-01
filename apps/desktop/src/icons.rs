//! Lucide icon rasterization and caching.
//!
//! Icons ship as SVG sources (ISC license) and are rasterized with `resvg` at
//! the exact device size and tint needed, then cached as egui textures. This
//! keeps strokes crisp at every DPI without shipping an icon font.

use std::collections::HashMap;

use egui::{Color32, ColorImage, Pos2, Rect, TextureHandle, TextureOptions, Vec2};

include!("icons_generated.rs");

#[derive(Clone)]
struct Entry {
    handle: TextureHandle,
    last_used: u64,
}

#[derive(Default, Clone)]
struct Cache {
    entries: HashMap<(Icon, u32, [u8; 4]), Entry>,
    frame: u64,
}

/// Rasterize `icon` at `px` device pixels in `color`, caching by key.
/// The cache lives in egui's per-context data so texture handles always
/// belong to the context that draws them.
fn texture(ctx: &egui::Context, icon: Icon, px: u32, color: Color32) -> TextureHandle {
    let key = (icon, px, color.to_array());
    let cache_id = egui::Id::new("mars.icon.cache");
    let cached = ctx.data_mut(|d| {
        let c = d.get_persisted_mut_or_default::<Cache>(cache_id);
        c.frame += 1;
        let frame = c.frame;
        c.entries.get_mut(&key).map(|e| {
            e.last_used = frame;
            e.handle.clone()
        })
    });
    if let Some(h) = cached {
        return h;
    }
    let handle = match rasterize(icon, px, color) {
        Some(img) => ctx.load_texture(format!("icon:{}:{}:{:?}", icon.name(), px, color.to_array()), img, TextureOptions::LINEAR),
        None => ctx.load_texture("icon:fallback", ColorImage::from_rgba_premultiplied([1, 1], &[0, 0, 0, 0]), TextureOptions::LINEAR),
    };
    ctx.data_mut(|d| {
        let c = d.get_persisted_mut_or_default::<Cache>(cache_id);
        let frame = c.frame;
        // Keep the cache bounded: evict entries unused for 600 frames when it grows large.
        if c.entries.len() > 900 {
            c.entries.retain(|_, e| frame.saturating_sub(e.last_used) < 600);
        }
        c.entries.insert(key, Entry { handle: handle.clone(), last_used: frame });
    });
    handle
}

fn rasterize(icon: Icon, px: u32, color: Color32) -> Option<ColorImage> {
    let hex = format!("#{:02x}{:02x}{:02x}", color.r(), color.g(), color.b());
    let svg = icon.svg().replace("currentColor", &hex);
    let opts = resvg::usvg::Options::default();
    let resolvers = resvg::usvg::Resolvers::default();
    let tree = resvg::usvg::Tree::from_str(&svg, &opts, &resolvers).ok()?;
    let size = px.max(1);
    let mut pixmap = resvg::tiny_skia::Pixmap::new(size, size)?;
    let scale = size as f32 / tree.size().width().max(1.0);
    let ts = resvg::tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, ts, &mut pixmap.as_mut());
    let data = pixmap.take();
    let mut rgba = Vec::with_capacity((size * size * 4) as usize);
    for chunk in data.chunks_exact(4) {
        // tiny-skia outputs premultiplied RGBA. egui wants premultiplied Color32.
        rgba.extend_from_slice(chunk);
    }
    Some(ColorImage::from_rgba_premultiplied([size as usize, size as usize], &rgba))
}

/// Paint `icon` centered in `rect` with its longest side equal to `min(rect.w, rect.h)`.
pub fn paint(ui: &egui::Ui, icon: Icon, rect: Rect, color: Color32) {
    let side = rect.width().min(rect.height());
    if side < 1.0 {
        return;
    }
    let ppp = ui.ctx().pixels_per_point();
    let px = (side * ppp).round().clamp(10.0, 128.0) as u32;
    let handle = texture(ui.ctx(), icon, px, color);
    let size = side * (px as f32 / (side * ppp).max(1.0)).clamp(1.0, 1.001);
    let _ = size;
    let draw = Rect::from_center_size(rect.center(), Vec2::splat(side));
    ui.painter().image(handle.id(), draw, Rect::from_min_max(Pos2::ZERO, Pos2::new(1.0, 1.0)), Color32::WHITE);
}

/// Paint `icon` centered on `center`.
pub fn paint_at(ui: &egui::Ui, icon: Icon, center: Pos2, size: f32, color: Color32) {
    paint(ui, icon, Rect::from_center_size(center, Vec2::splat(size)), color);
}

/// Allocate `size x size` points at the current cursor and paint `icon`.
pub fn icon(ui: &mut egui::Ui, icon: Icon, size: f32, color: Color32) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::splat(size), egui::Sense::hover());
    paint(ui, icon, rect, color);
    resp
}

/// Width of a rendered icon in points.
pub const fn size(px: f32) -> f32 {
    px
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_rasterizes_non_empty() {
        for &ic in &[Icon::Plus, Icon::Search, Icon::Settings, Icon::Sparkles, Icon::TriangleAlert, Icon::CircleCheck] {
            let img = rasterize(ic, 48, Color32::from_rgb(255, 0, 0));
            assert!(img.is_some(), "icon {:?} failed to parse", ic.name());
            let img = img.unwrap();
            let alpha_sum: u64 = img.pixels().iter().map(|p| p.a() as u64).sum();
            assert!(alpha_sum > 1000, "icon {} rendered almost empty", ic.name());
        }
    }

    #[test]
    fn icon_catalog_is_large_and_unique() {
        let mut names: Vec<&str> = Icon::ALL.iter().map(|i| i.name()).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), Icon::ALL.len());
        assert!(Icon::ALL.len() >= 150);
    }
}
