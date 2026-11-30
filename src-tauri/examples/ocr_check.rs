use paddle_ocr_rs::ocr_lite::OcrLite;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let dir = args
        .get(1)
        .cloned()
        .unwrap_or_else(|| "resources/ocr".to_string());
    let img = args.get(2).cloned().unwrap_or_else(|| {
        eprintln!("usage: cargo run --example ocr_check -- <model_dir> <image_path> [rec_model]");
        std::process::exit(2);
    });
    let rec = args
        .get(3)
        .cloned()
        .unwrap_or_else(|| "rec_ch.onnx".to_string());

    let mut ocr = OcrLite::new();
    ocr.init_models(
        &format!("{dir}/det.onnx"),
        &format!("{dir}/cls.onnx"),
        &format!("{dir}/{rec}"),
        2,
    )
    .expect("init_models failed");

    let res = ocr
        .detect_from_path(&img, 50, 1024, 0.5, 0.3, 1.6, true, false)
        .expect("detect failed");
    println!("=== OCR result ===");
    for b in &res.text_blocks {
        println!("text: {} score: {:.4}", b.text, b.text_score);
    }
}
