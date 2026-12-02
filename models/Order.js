const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema({
    userId: Number,
    username: String,
    format: String,
    color: String,
    characters: { type: String, default: "1" },
    background: { type: String, default: "None" },
    description: String,
    imageBase64: String, 
    status: { type: String, default: 'pending' }, 
    price: { type: Number, default: 0 },
    priceUah: Number,
    priceUsdt: Number,
    priceStars: Number,
    paymentMethod: String,
    isUrgent: { type: Boolean, default: false },
    finalImageFileId: { type: String, default: null },
    rating: { type: Number, default: 0 },
    reviewText: { type: String, default: '' },
    tipAmount: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Order', orderSchema);