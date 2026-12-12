//! Embedded admin SPA, replaceable public themes, and theme archive management.

mod static_host;
mod theme_pkg;

pub(crate) use static_host::{serve, site_icon};
pub(crate) use theme_pkg::{
    install, preview, remove, selectable, themes, valid_short, Theme, GZIP_MAGIC,
};
